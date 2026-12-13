/** WASI-based FileHandle implementation (taglib-1dfc split). */

import type {
  FileHandle,
  RawChapter,
  RawEventTimingCodes,
  RawId3v2Frame,
  RawLyrics,
  RawPicture,
  RawSynchronizedLyrics,
} from "../../wasm.ts";
import type { BasicTagData, RawMP4FreeformItem } from "../../types/tags.ts";
import type {
  EditedFieldValues,
  MP4AtomEditWire,
} from "../../types/mp4-atom-edits.ts";
import type { AudioProperties, SaveOptions } from "../../types.ts";
import type { WasiModule } from "./types.ts";
import { WasiExecutionError } from "./types.ts";
import {
  deferredDiinWrites,
  recordDiinIntent,
} from "../../utils/diin-intent.ts";
import {
  applyPairOverlay,
  isPairComponentKey,
  pairIntentFromWire,
  pairIntentWire,
  pairUpdateFromEntries,
  stagePairOperation,
  type PairIntentTransfer,
  type PairValidationKind,
  type PairWriteUpdate,
} from "../../utils/pair-intent.ts";
import {
  loadMp4PairTransfer,
  mp4PairTransfer,
  stageMp4PairOperation,
  withMp4PairChanges,
} from "../../taglib/mp4-pair-intent.ts";
import {
  createHandleState,
  destroy,
  getBuffer,
  type HandleState,
  isValid,
  loadBuffer,
  loadPath,
  markDirty,
  save,
  settlePendingState,
} from "./handle-state.ts";
import { commitWrittenValues, recordWrittenValues } from "./write-delta.ts";
import { basicTagWriteEntries } from "../../taglib/mp4-atom-writes.ts";
import { isStructuredChannel } from "./tag-keys.ts";
import * as audio from "./audio-properties.ts";
import * as props from "./property-surface.ts";
import * as mp4 from "./mp4-items.ts";
import * as fields from "./structured-fields.ts";

export class WasiFileHandle implements FileHandle {
  private readonly state: HandleState;
  private destroyed = false;

  constructor(wasiModule: WasiModule) {
    this.state = createHandleState(wasiModule);
  }

  private checkNotDestroyed(): void {
    if (this.destroyed) {
      throw new WasiExecutionError("FileHandle has been destroyed");
    }
  }

  private get isMp4(): boolean {
    return audio.isMP4(this.state.tagData, this.state.fileData);
  }

  private pairKind(): PairValidationKind {
    // The capability is the LOADED owner's class, emitted by the read
    // snapshot (plan §C); a byte-based detector misclassifies e.g. a FLAC
    // behind an ID3v2 tag larger than a fixed header window.
    const kind = this.state.tagData?._pairValidation;
    return kind === "mp4" || kind === "folding" ? kind : "separate";
  }

  /** Stage one operation's pair components; MP4 resolves its atom last. */
  stagePairWrite(update: PairWriteUpdate): void {
    this.checkNotDestroyed();
    if (this.isMp4) {
      const staged = stageMp4PairOperation(
        this.state.pairIntent,
        this.state.mp4Baseline,
        update,
        (atom) => mp4.getMP4Item(this.state, atom),
      );
      this.state.pairIntent = staged.intent;
      this.state.atomEdits = withMp4PairChanges(
        this.state.atomEdits,
        staged.changes,
      );
      return;
    }
    this.state.pairIntent = stagePairOperation(
      this.state.pairIntent,
      update,
      this.pairKind(),
    );
    this.state.tagData = applyPairOverlay(
      this.state.tagData ?? {},
      this.state.pairIntent,
    );
  }

  getPairIntent(): PairIntentTransfer {
    this.checkNotDestroyed();
    if (this.isMp4) {
      return mp4PairTransfer(this.state.pairIntent, this.state.mp4Baseline);
    }
    return { entries: pairIntentWire(this.state.pairIntent) };
  }

  setPairIntent(transfer: PairIntentTransfer): void {
    this.checkNotDestroyed();
    if (this.isMp4) {
      this.state.pairIntent = loadMp4PairTransfer(
        this.state.mp4Baseline,
        transfer,
      );
      return;
    }
    this.state.pairIntent = pairIntentFromWire(transfer.entries);
    this.state.tagData = applyPairOverlay(
      this.state.tagData ?? {},
      this.state.pairIntent,
    );
  }

  /** Whether this file has a DIIN owner (DSDIFF); only it records DIIN intent. */
  private recordsDiinIntent(): boolean {
    return (
      audio.getFormat(this.state.tagData, this.state.fileData) === "DSDIFF"
    );
  }

  loadFromBuffer(buffer: Uint8Array): boolean {
    this.checkNotDestroyed();
    loadBuffer(this.state, buffer);
    return true;
  }

  loadFromPath(path: string): boolean {
    this.checkNotDestroyed();
    loadPath(this.state, path);
    return true;
  }

  /** Reload from the committed WASI path after an external in-place commit. */
  reloadFromCommitted(): boolean {
    this.checkNotDestroyed();
    const path = this.state.filePath;
    if (path === null) return false;
    loadPath(this.state, path);
    return true;
  }

  isValid(): boolean {
    this.checkNotDestroyed();
    return isValid(this.state);
  }

  save(options?: SaveOptions): boolean {
    this.checkNotDestroyed();
    return save(this.state, options);
  }

  /** Drop every pending write record after an external in-place commit. */
  settlePendingState(): void {
    this.checkNotDestroyed();
    settlePendingState(this.state);
  }

  getBuffer(): Uint8Array {
    this.checkNotDestroyed();
    return getBuffer(this.state);
  }

  getTagData(): BasicTagData {
    this.checkNotDestroyed();
    return mp4.getTagData(this.state);
  }

  setTagData(data: Partial<BasicTagData>): void {
    this.checkNotDestroyed();
    if (this.isMp4) {
      mp4.applyBasicWrite(this.state, data);
      return;
    }
    const rest: Partial<BasicTagData> = { ...data };
    delete rest.track;
    if (data.track !== undefined) {
      this.stagePairWrite(
        data.track <= 0
          ? { track: { familyClear: true } }
          : { track: { number: [String(data.track)] } },
      );
    }
    const { entries } = basicTagWriteEntries(rest);
    commitWrittenValues(
      this.state.writtenFields,
      recordWrittenValues(this.state.writtenFields, entries),
    );
    if (this.recordsDiinIntent()) {
      recordDiinIntent(this.state.diinIntent, entries);
    }
    this.state.tagData = props.setBasicTagData(this.state.tagData, rest);
  }

  /** Whether a tracked channel changed; undefined for an untracked field. */
  isFieldDirty(field: string): boolean | undefined {
    this.checkNotDestroyed();
    return isStructuredChannel(field) ? this.state.dirty.has(field) : undefined;
  }

  getAudioProperties(): AudioProperties | null {
    this.checkNotDestroyed();
    return audio.getAudioProperties(this.state.tagData);
  }

  getFormat(): string {
    this.checkNotDestroyed();
    return audio.getFormat(this.state.tagData, this.state.fileData);
  }

  isMP4(): boolean {
    this.checkNotDestroyed();
    return audio.isMP4(this.state.tagData, this.state.fileData);
  }

  getProperties(): Record<string, string[]> {
    this.checkNotDestroyed();
    return mp4.getProperties(this.state);
  }

  setProperties(properties: Record<string, string[]>): void {
    this.checkNotDestroyed();
    if (this.isMp4) {
      mp4.applyProperties(this.state, properties);
      return;
    }
    const update = pairUpdateFromEntries(properties);
    const candidate = stagePairOperation(
      this.state.pairIntent,
      update,
      this.pairKind(),
    );
    const rest: Record<string, string[]> = {};
    for (const [key, values] of Object.entries(properties)) {
      if (!isPairComponentKey(key)) rest[key] = values;
    }
    commitWrittenValues(
      this.state.writtenFields,
      recordWrittenValues(this.state.writtenFields, rest),
    );
    if (this.recordsDiinIntent()) {
      recordDiinIntent(this.state.diinIntent, rest);
    }
    this.state.pairIntent = candidate;
    this.state.tagData = applyPairOverlay(
      props.setProperties(this.state.tagData, rest),
      candidate,
    );
  }

  getProperty(key: string): string {
    this.checkNotDestroyed();
    return mp4.getProperty(this.state, key);
  }

  setProperty(key: string, value: string): void {
    this.checkNotDestroyed();
    if (this.isMp4) {
      mp4.applyProperty(this.state, key, value);
      return;
    }
    const entries = { [key]: value === "" ? [] : [value] };
    const update = pairUpdateFromEntries(entries);
    const candidate = stagePairOperation(
      this.state.pairIntent,
      update,
      this.pairKind(),
    );
    const pairKey = isPairComponentKey(key);
    if (this.recordsDiinIntent() && !pairKey) {
      recordDiinIntent(this.state.diinIntent, entries);
    }
    this.state.pairIntent = candidate;
    if (pairKey) {
      this.state.tagData = applyPairOverlay(
        this.state.tagData ?? {},
        candidate,
      );
      return;
    }
    commitWrittenValues(
      this.state.writtenFields,
      recordWrittenValues(this.state.writtenFields, entries),
    );
    this.state.tagData = applyPairOverlay(
      props.setProperty(this.state.tagData, key, value),
      candidate,
    );
  }

  getMP4Item(key: string): string {
    this.checkNotDestroyed();
    return mp4.getMP4Item(this.state, key);
  }

  setMP4Item(key: string, value: string): void {
    this.checkNotDestroyed();
    mp4.setMP4Item(this.state, key, value);
  }

  hasMP4Item(key: string): boolean {
    this.checkNotDestroyed();
    return mp4.hasMP4Item(this.state, key);
  }

  getMp4ItemRemovals(): string[] | undefined {
    this.checkNotDestroyed();
    return mp4.getMp4ItemRemovals(this.state.tagData);
  }

  setMp4ItemRemovals(removals: string[]): void {
    this.checkNotDestroyed();
    this.state.tagData = mp4.setMp4ItemRemovals(this.state.tagData, removals);
  }

  getMp4ItemValues(): Record<string, string> | undefined {
    this.checkNotDestroyed();
    return mp4.getMp4ItemValues(this.state.tagData);
  }

  setMp4ItemValues(values: Record<string, string>): void {
    this.checkNotDestroyed();
    this.state.tagData = mp4.setMp4ItemValues(this.state.tagData, values);
  }

  removeMP4Item(key: string): void {
    this.checkNotDestroyed();
    mp4.removeMP4Item(this.state, key);
  }

  getMP4FreeformItems(): RawMP4FreeformItem[] {
    this.checkNotDestroyed();
    return mp4.getFreeformItems(this.state);
  }

  getMp4ItemNames(): string[] | undefined {
    this.checkNotDestroyed();
    const names = this.state.tagData?._mp4ItemNames;
    return Array.isArray(names) ? names.map((name) => String(name)) : undefined;
  }

  setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): void {
    this.checkNotDestroyed();
    mp4.setFreeformItems(this.state, items);
  }

  getMp4AtomEdits(): MP4AtomEditWire[] {
    this.checkNotDestroyed();
    return mp4.getMp4AtomEdits(this.state);
  }

  setMp4AtomEdits(edits: readonly MP4AtomEditWire[]): void {
    this.checkNotDestroyed();
    mp4.setMp4AtomEdits(this.state, edits);
  }

  getEditedFields(): EditedFieldValues {
    this.checkNotDestroyed();
    return mp4.getEditedFields(this.state);
  }

  getPictures(): RawPicture[] {
    this.checkNotDestroyed();
    return fields.getPictures(this.state.tagData);
  }

  setPictures(pictures: RawPicture[]): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.setPictures(this.state.tagData, pictures);
    markDirty(this.state, "pictures");
  }

  addPicture(picture: RawPicture): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.addPicture(this.state.tagData, picture);
    markDirty(this.state, "pictures");
  }

  removePictures(): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.removePictures(this.state.tagData);
    markDirty(this.state, "pictures");
  }

  getChapters(): RawChapter[] {
    this.checkNotDestroyed();
    return fields.getChapters(this.state.tagData);
  }

  setChapters(chapters: RawChapter[], mp4ChapterStyle: string): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.setChapters(
      this.state.tagData,
      chapters,
      mp4ChapterStyle,
    );
    markDirty(this.state, "chapters");
  }

  getSynchronizedLyrics(): RawSynchronizedLyrics[] {
    this.checkNotDestroyed();
    return fields.getSynchronizedLyrics(this.state.tagData);
  }

  setSynchronizedLyrics(entries: RawSynchronizedLyrics[]): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.setSynchronizedLyrics(
      this.state.tagData,
      entries,
    );
    markDirty(this.state, "synchronizedLyrics");
  }

  getEventTimingCodes(): RawEventTimingCodes | undefined {
    this.checkNotDestroyed();
    return fields.getEventTimingCodes(this.state.tagData);
  }

  setEventTimingCodes(codes: RawEventTimingCodes | null): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.setEventTimingCodes(this.state.tagData, codes);
    markDirty(this.state, "eventTimingCodes");
  }

  getBextData(): Uint8Array | undefined {
    this.checkNotDestroyed();
    return fields.getBextData(this.state.tagData);
  }

  setBextData(data: Uint8Array | null): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.setBextData(this.state.tagData, data);
    markDirty(this.state, "bextData");
  }

  getIxml(): string | undefined {
    this.checkNotDestroyed();
    return fields.getIxml(this.state.tagData);
  }

  setIxml(data: string | null): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.setIxml(this.state.tagData, data);
    markDirty(this.state, "ixml");
  }

  hasId3Tags(): { v1: boolean; v2: boolean } {
    this.checkNotDestroyed();
    return fields.hasId3Tags(this.state.tagData);
  }

  stripId3Tags(opts: { v1: boolean; v2: boolean }): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.stripId3Tags(this.state.tagData, opts);
  }

  getStagedId3Strip(): { v1: boolean; v2: boolean } | undefined {
    this.checkNotDestroyed();
    const staged = this.state.tagData?._stripId3 as
      | { v1?: boolean; v2?: boolean }
      | undefined;
    return staged === undefined
      ? undefined
      : { v1: staged.v1 === true, v2: staged.v2 === true };
  }

  setStagedId3Strip(opts: { v1: boolean; v2: boolean }): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.stripId3Tags(this.state.tagData, opts);
  }

  getRatings(): { rating: number; email: string; counter: number }[] {
    this.checkNotDestroyed();
    return mp4.getRatings(this.state);
  }

  setRatings(
    ratings: { rating: number; email?: string; counter?: number }[],
  ): void {
    this.checkNotDestroyed();
    mp4.setRatings(this.state, ratings);
    markDirty(this.state, "ratings");
  }

  getLyrics(): RawLyrics[] {
    this.checkNotDestroyed();
    return mp4.getLyrics(this.state);
  }

  setLyrics(lyrics: RawLyrics[]): void {
    this.checkNotDestroyed();
    if (audio.isMP4(this.state.tagData, this.state.fileData)) {
      mp4.applyLyrics(this.state, lyrics);
      return;
    }
    commitWrittenValues(
      this.state.writtenFields,
      recordWrittenValues(this.state.writtenFields, {
        LYRICS: lyrics.map((lyric) => lyric.text).filter((text) => text !== ""),
      }),
    );
    this.state.tagData = fields.setLyrics(this.state.tagData, lyrics);
  }

  getId3v2Frames(id: string): RawId3v2Frame[] {
    this.checkNotDestroyed();
    return fields.getId3v2Frames(this.state, id);
  }

  setId3v2Frames(id: string, data: Uint8Array[]): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.setId3v2Frames(this.state.tagData, id, data);
  }

  removeId3v2Frames(id: string): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.removeId3v2Frames(this.state.tagData, id);
  }

  getStagedId3v2Frames(): Record<string, Uint8Array[]> | undefined {
    return fields.getStagedId3v2Frames(this.state.tagData);
  }

  getDeferredTagWrites(): { key: string; values: string[] }[] | undefined {
    const deferred = deferredDiinWrites(
      this.state.diinIntent,
      this.state.writtenFields,
    );
    return deferred.length > 0 ? deferred : undefined;
  }

  destroy(): void {
    destroy(this.state);
    this.destroyed = true;
  }
}
