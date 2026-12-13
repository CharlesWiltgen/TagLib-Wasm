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
import { FileOperationError } from "../../errors.ts";
import { recordDiinIntent } from "../../utils/diin-intent.ts";
import {
  applyPairOverlay,
  isPairComponentKey,
  pairIntentFromWire,
  pairUpdateFromEntries,
  stagePairOperation,
  type PairIntentTransfer,
  type PairValidationKind,
  type PairWriteUpdate,
} from "../../utils/pair-intent.ts";
import {
  loadMp4PairTransfer,
  stageMp4PairOperation,
  withMp4PairChanges,
} from "../../taglib/mp4-pair-intent.ts";
import {
  adoptCommitted,
  createHandleState,
  destroy,
  getBuffer,
  type HandleState,
  invalidateReadProjection,
  isValid,
  loadBuffer,
  loadPath,
  save,
  settlePendingState,
} from "./handle-state.ts";
import {
  recordBextData,
  recordChapters,
  recordEventTimingCodes,
  recordId3Strip,
  recordId3v2Frames,
  recordIxml,
  recordLyrics,
  recordMp4ItemRemovals,
  recordMp4ItemValues,
  recordPictureWrite,
  recordRatings,
  recordSynchronizedLyrics,
  structuredChannelTouched,
  type WriteRecord,
} from "../../taglib/write-record/index.ts";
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

  /**
   * A post-commit reload failure invalidates the read projection: tag reads
   * must fail loudly instead of reporting the pre-commit state as current.
   */
  private checkProjection(): void {
    this.checkNotDestroyed();
    if (this.state.projectionInvalid) {
      throw new FileOperationError(
        "read",
        "The file was saved, but its committed bytes could not be reloaded: reopen the file to continue",
        this.state.filePath ?? undefined,
      );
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

  /** Whether this handle's committed storage is its WASI-namespace path. */
  isPathMode(): boolean {
    this.checkNotDestroyed();
    return this.state.filePath !== null;
  }

  /** The path a native write completed on in the last save attempt. */
  lastCommittedPath(): string | null {
    this.checkNotDestroyed();
    return this.state.lastCommittedPath;
  }

  /**
   * Adopt a committed save: the captured edits are already dropped by the
   * caller; refresh the read projection from the committed destination. A
   * path-mode handle keeps its no-bytes model and reloads its stored path.
   */
  adoptCommitted(bytes: Uint8Array): boolean {
    this.checkNotDestroyed();
    if (this.state.filePath === null) {
      return adoptCommitted(this.state, bytes);
    }
    try {
      return this.reloadFromCommitted();
    } catch {
      invalidateReadProjection(this.state);
      return false;
    }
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
    this.checkProjection();
    return getBuffer(this.state);
  }

  getTagData(): BasicTagData {
    this.checkProjection();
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
    return isStructuredChannel(field)
      ? structuredChannelTouched(this.state.structured, field)
      : undefined;
  }

  /** The complete pending-write record a reconstruct replays. */
  getWriteRecord(): WriteRecord {
    this.checkNotDestroyed();
    return this.state;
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
    this.checkProjection();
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
    this.checkProjection();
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
    this.checkProjection();
    return mp4.getMP4Item(this.state, key);
  }

  setMP4Item(key: string, value: string): void {
    this.checkNotDestroyed();
    mp4.setMP4Item(this.state, key, value);
  }

  hasMP4Item(key: string): boolean {
    this.checkProjection();
    return mp4.hasMP4Item(this.state, key);
  }

  setMp4ItemRemovals(removals: string[]): void {
    this.checkNotDestroyed();
    recordMp4ItemRemovals(this.state, removals);
    this.state.tagData = mp4.setMp4ItemRemovals(this.state.tagData, removals);
  }

  setMp4ItemValues(values: Record<string, string>): void {
    this.checkNotDestroyed();
    recordMp4ItemValues(this.state, values);
    this.state.tagData = mp4.setMp4ItemValues(this.state.tagData, values);
  }

  removeMP4Item(key: string): void {
    this.checkNotDestroyed();
    mp4.removeMP4Item(this.state, key);
  }

  getMP4FreeformItems(): RawMP4FreeformItem[] {
    this.checkProjection();
    return mp4.getFreeformItems(this.state);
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
    this.checkProjection();
    return fields.getPictures(this.state.tagData);
  }

  setPictures(pictures: RawPicture[]): void {
    this.checkNotDestroyed();
    recordPictureWrite(this.state, { kind: "set", pictures });
    this.state.tagData = fields.setPictures(this.state.tagData, pictures);
  }

  addPicture(picture: RawPicture): void {
    this.checkNotDestroyed();
    recordPictureWrite(this.state, { kind: "add", picture });
    this.state.tagData = fields.addPicture(this.state.tagData, picture);
  }

  removePictures(): void {
    this.checkNotDestroyed();
    recordPictureWrite(this.state, { kind: "remove" });
    this.state.tagData = fields.removePictures(this.state.tagData);
  }

  getChapters(): RawChapter[] {
    this.checkProjection();
    return fields.getChapters(this.state.tagData);
  }

  setChapters(chapters: RawChapter[], mp4ChapterStyle: string): void {
    this.checkNotDestroyed();
    recordChapters(this.state, chapters, mp4ChapterStyle);
    this.state.tagData = fields.setChapters(
      this.state.tagData,
      chapters,
      mp4ChapterStyle,
    );
  }

  getSynchronizedLyrics(): RawSynchronizedLyrics[] {
    this.checkProjection();
    return fields.getSynchronizedLyrics(this.state.tagData);
  }

  setSynchronizedLyrics(entries: RawSynchronizedLyrics[]): void {
    this.checkNotDestroyed();
    recordSynchronizedLyrics(this.state, entries);
    this.state.tagData = fields.setSynchronizedLyrics(
      this.state.tagData,
      entries,
    );
  }

  getEventTimingCodes(): RawEventTimingCodes | undefined {
    this.checkProjection();
    return fields.getEventTimingCodes(this.state.tagData);
  }

  setEventTimingCodes(codes: RawEventTimingCodes | null): void {
    this.checkNotDestroyed();
    recordEventTimingCodes(this.state, codes);
    this.state.tagData = fields.setEventTimingCodes(this.state.tagData, codes);
  }

  getBextData(): Uint8Array | undefined {
    this.checkProjection();
    return fields.getBextData(this.state.tagData);
  }

  setBextData(data: Uint8Array | null): void {
    this.checkNotDestroyed();
    recordBextData(this.state, data);
    this.state.tagData = fields.setBextData(this.state.tagData, data);
  }

  getIxml(): string | undefined {
    this.checkProjection();
    return fields.getIxml(this.state.tagData);
  }

  setIxml(data: string | null): void {
    this.checkNotDestroyed();
    recordIxml(this.state, data);
    this.state.tagData = fields.setIxml(this.state.tagData, data);
  }

  hasId3Tags(): { v1: boolean; v2: boolean } {
    this.checkProjection();
    return fields.hasId3Tags(this.state.tagData);
  }

  stripId3Tags(opts: { v1: boolean; v2: boolean }): void {
    this.checkNotDestroyed();
    recordId3Strip(this.state, opts);
    this.state.tagData = fields.stripId3Tags(this.state.tagData, opts);
  }

  setStagedId3Strip(opts: { v1: boolean; v2: boolean }): void {
    this.checkNotDestroyed();
    recordId3Strip(this.state, opts);
    this.state.tagData = fields.stripId3Tags(this.state.tagData, opts);
  }

  getRatings(): { rating: number; email: string; counter: number }[] {
    this.checkProjection();
    return mp4.getRatings(this.state);
  }

  setRatings(
    ratings: { rating: number; email?: string; counter?: number }[],
  ): void {
    this.checkNotDestroyed();
    mp4.setRatings(this.state, ratings);
    recordRatings(this.state, ratings);
  }

  getLyrics(): RawLyrics[] {
    this.checkProjection();
    return mp4.getLyrics(this.state);
  }

  setLyrics(lyrics: RawLyrics[]): void {
    this.checkNotDestroyed();
    recordLyrics(this.state, lyrics);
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
    this.checkProjection();
    return fields.getId3v2Frames(this.state, id);
  }

  setId3v2Frames(id: string, data: Uint8Array[]): void {
    this.checkNotDestroyed();
    recordId3v2Frames(this.state, id, data);
    this.state.tagData = fields.setId3v2Frames(this.state.tagData, id, data);
  }

  removeId3v2Frames(id: string): void {
    this.checkNotDestroyed();
    recordId3v2Frames(this.state, id, []);
    this.state.tagData = fields.removeId3v2Frames(this.state.tagData, id);
  }

  getStagedId3v2Frames(): Record<string, Uint8Array[]> | undefined {
    if (this.state.stagedId3v2Frames.size === 0) return undefined;
    const staged: Record<string, Uint8Array[]> = {};
    for (const [id, bodies] of this.state.stagedId3v2Frames) {
      staged[id] = bodies.map((body) => new Uint8Array(body));
    }
    return staged;
  }

  destroy(): void {
    destroy(this.state);
    this.destroyed = true;
  }
}
