/** The FileHandle of both backends: one parsed TagLib file per handle. */

import type {
  HeldMetadata,
  FileHandle,
  RawChapter,
  RawEventTimingCodes,
  RawId3v2Frame,
  RawLyrics,
  RawPicture,
  RawSynchronizedLyrics,
} from "../../wasm.ts";
import type {
  PropertyInput,
  RawMP4FreeformItem,
  TagWriteResult,
} from "../../types/tags.ts";
import type { AudioProperties, SaveOptions } from "../../types.ts";
import type { FileIdentity } from "../../utils/file-identity.ts";
import type { FileContent } from "../../utils/publish.ts";
import type { WasiModule } from "./types.ts";
import { isTagLibError, taglibError } from "../../errors/base.ts";
import { mayBeHalfDone } from "../native-error.ts";
import {
  type HandleMutations,
  refusableArgument,
} from "../../taglib/partial-edits.ts";
import {
  destroy,
  ensureFresh,
  getBuffer,
  getBufferSize as getBufferSizeState,
  type HandleState,
  createHandleState,
  invalidate,
  markEdited,
  invalidateHandle,
  isMp4,
  isValid,
  loadBuffer,
  loadPartial as loadPartialState,
  loadPath,
  pathContent,
  settleSource,
  save,
} from "./handle-state.ts";
import * as audio from "./audio-properties.ts";
import * as props from "./property-surface.ts";
import * as fields from "./structured-fields.ts";
import * as mp4 from "./mp4-live-reads.ts";
import { freeformAtomEdits } from "../../taglib/mp4-atom-writes.ts";
import {
  liveHolds,
  applyLiveStructuredWrite,
  readLiveId3v2Frames,
  setLivePictures,
  setLiveProperties,
  stripLiveId3Tags,
} from "./live-io.ts";
import {
  type PropertyEditOptions,
  runPropertyEdit,
  runTagRemoval,
} from "../../taglib/property-merge.ts";

const encoder = new TextEncoder();

export class WasiFileHandle implements FileHandle {
  private readonly state: HandleState;
  private destroyed = false;

  constructor(wasiModule: WasiModule) {
    this.state = createHandleState(wasiModule);
  }

  private get live(): number {
    return this.state.live;
  }

  private get data(): Record<string, unknown> {
    return ensureFresh(this.state);
  }

  private checkNotDestroyed(): void {
    if (this.destroyed) {
      throw taglibError("HANDLE_DISPOSED", "The file handle is destroyed", {});
    }
  }

  loadFromBuffer(buffer: Uint8Array, filenameHint?: string): boolean {
    this.checkNotDestroyed();
    loadBuffer(this.state, buffer, filenameHint);
    return true;
  }

  nativeClass(): unknown {
    return this.live;
  }

  loadFromBufferLike(buffer: Uint8Array, nativeClass: unknown): boolean {
    this.checkNotDestroyed();
    if (typeof nativeClass !== "number" || nativeClass === 0) return false;
    loadBuffer(this.state, buffer, undefined, nativeClass);
    return true;
  }

  loadPartialLike(
    head: Uint8Array,
    tail: Uint8Array,
    totalSize: number,
    nativeClass: unknown,
  ): boolean {
    this.checkNotDestroyed();
    if (typeof nativeClass !== "number" || nativeClass === 0) return false;
    loadPartialState(this.state, head, tail, totalSize, undefined, nativeClass);
    return true;
  }

  loadFromPath(path: string, size?: number): boolean {
    this.checkNotDestroyed();
    loadPath(this.state, path, size);
    return true;
  }

  pathContent(): FileContent | undefined {
    this.checkNotDestroyed();
    return pathContent(this.state);
  }

  settleSource(): void {
    this.checkNotDestroyed();
    settleSource(this.state);
  }

  loadPartial(
    head: Uint8Array,
    tail: Uint8Array,
    totalSize: number,
    filenameHint?: string,
  ): boolean {
    this.checkNotDestroyed();
    loadPartialState(this.state, head, tail, totalSize, filenameHint);
    return true;
  }

  isValid(): boolean {
    this.checkNotDestroyed();
    return isValid(this.state);
  }

  save(options?: SaveOptions): void {
    this.checkNotDestroyed();
    save(this.state, options);
  }

  isEdited(): boolean {
    return this.state.edited;
  }

  getBuffer(): Uint8Array<ArrayBuffer> {
    this.checkNotDestroyed();
    return getBuffer(this.state);
  }

  getBufferSize(): number {
    this.checkNotDestroyed();
    return getBufferSizeState(this.state);
  }

  getAudioProperties(): AudioProperties | null {
    this.checkNotDestroyed();
    return audio.getAudioProperties(this.data);
  }

  getFormat(): string {
    this.checkNotDestroyed();
    return audio.getFormat(this.data);
  }

  isMP4(): boolean {
    this.checkNotDestroyed();
    return isMp4(this.state);
  }

  /** Fresh native property map; never exposes the cached arrays. */
  private nativeProperties(): Record<string, string[]> {
    ensureFresh(this.state);
    return this.state.rawProperties ?? {};
  }

  getProperties(): Record<string, string[]> {
    this.checkNotDestroyed();
    const native = this.nativeProperties();
    const copy: Record<string, string[]> = {};
    for (const [key, values] of Object.entries(native)) {
      Object.defineProperty(copy, key, {
        value: [...values],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return copy;
  }

  setProperties(
    properties: PropertyInput,
    options?: PropertyEditOptions,
  ): TagWriteResult {
    this.checkNotDestroyed();
    // A failed apply can leave part of the edit applied, so the cached
    // projection is dropped whether or not the write is accepted.
    invalidate(this.state);
    const { changed, ...result } = runPropertyEdit(
      properties,
      options,
      () => this.getFormat(),
      (patch) =>
        this.edit(() => setLiveProperties(this.state.wasi, this.live, patch)),
    );
    if (changed) markEdited(this.state);
    return result;
  }

  getProperty(key: string): string {
    this.checkNotDestroyed();
    return props.getProperty(this.data, key);
  }

  setProperty(key: string, value: string): boolean {
    this.checkNotDestroyed();
    // A single-property write goes through the same native patch merge as a
    // multi-property edit, so alias spellings are replaced/removed against the
    // live File::properties() map rather than a projected cache.
    this.setProperties({ [key]: value });
    return true;
  }

  getMP4Item(key: string): string {
    this.checkNotDestroyed();
    return mp4.getMP4Item(this.data, key);
  }

  setMP4Item(key: string, value: string): boolean {
    this.checkNotDestroyed();
    return this.applyStructured("setMP4Item", {
      _mp4AtomEdits: [[key, 1, value === "" ? [] : [encoder.encode(value)]]],
    });
  }

  removeMP4Item(key: string): boolean {
    this.checkNotDestroyed();
    return this.applyStructured("removeMP4Item", {
      _mp4AtomEdits: [[key, 1, []]],
    });
  }

  getMP4FreeformItems(): RawMP4FreeformItem[] {
    this.checkNotDestroyed();
    return mp4.freeformItems(this.data);
  }

  setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): boolean {
    this.checkNotDestroyed();
    const edits = freeformAtomEdits(this.getMP4FreeformItems(), items);
    if (edits.length === 0) return true;
    // One native operation: the decoder reads the whole edit vector and
    // replay validates every edit before applying any of them.
    return this.applyStructured("setMP4FreeformItems", {
      _mp4AtomEdits: edits.map((edit) => [
        edit.atom,
        edit.type,
        edit.values.map((value) => new Uint8Array(value)),
      ]),
    });
  }

  getPictures(): RawPicture<Uint8Array<ArrayBuffer>>[] {
    this.checkNotDestroyed();
    return fields.getPictures(this.data);
  }

  setPictures(pictures: RawPicture[]): boolean {
    this.checkNotDestroyed();
    invalidate(this.state);
    // The C++ tells whether the pictures changed (taglib-mfmy.80).
    const changed = this.edit(() =>
      setLivePictures(this.state.wasi, this.live, pictures),
    );
    if (changed) {
      markEdited(this.state);
    }
    return true;
  }

  addPicture(picture: RawPicture): boolean {
    this.checkNotDestroyed();
    // Append through the native picture list, never getPictures() + replace:
    // the JS projection omits FLAC/Xiph dimensions, depth and palette fields.
    return this.applyStructured("addPicture", { _addPicture: picture });
  }

  replacePictureByType(picture: RawPicture): boolean {
    this.checkNotDestroyed();
    // Targeted native replace keeps untouched entries (FLAC/Xiph dimensions,
    // depth and palette fields) intact.
    return this.applyStructured("replacePictureByType", {
      _replacePictureByType: picture,
    });
  }

  removePictures(): boolean {
    this.checkNotDestroyed();
    return this.setPictures([]);
  }

  getChapters(): RawChapter[] {
    this.checkNotDestroyed();
    return fields.getChapters(this.data);
  }

  setChapters(chapters: RawChapter[], mp4ChapterStyle: string): boolean {
    this.checkNotDestroyed();
    return this.applyStructured("setChapters", {
      chapters,
      _mp4ChapterStyle: mp4ChapterStyle,
    });
  }

  getSynchronizedLyrics(): RawSynchronizedLyrics[] {
    this.checkNotDestroyed();
    return fields.getSynchronizedLyrics(this.data);
  }

  setSynchronizedLyrics(entries: RawSynchronizedLyrics[]): boolean {
    this.checkNotDestroyed();
    return this.applyStructured("setSynchronizedLyrics", {
      synchronizedLyrics: entries,
    });
  }

  getEventTimingCodes(): RawEventTimingCodes | undefined {
    this.checkNotDestroyed();
    return fields.getEventTimingCodes(this.data);
  }

  setEventTimingCodes(codes: RawEventTimingCodes | null): boolean {
    this.checkNotDestroyed();
    return this.applyStructured("setEventTimingCodes", {
      eventTimingCodes: codes,
    });
  }

  getBextData(): Uint8Array<ArrayBuffer> | undefined {
    this.checkNotDestroyed();
    return fields.getBextData(this.data);
  }

  setBextData(data: Uint8Array | null): boolean {
    this.checkNotDestroyed();
    return this.applyStructured("setBextData", { bextData: data });
  }

  getIxml(): string | undefined {
    this.checkNotDestroyed();
    return fields.getIxml(this.data);
  }

  setIxml(data: string | null): boolean {
    this.checkNotDestroyed();
    return this.applyStructured("setIxml", { ixml: data });
  }

  removeOtherComments(): boolean {
    this.checkNotDestroyed();
    return this.applyStructured("removeOtherComments", { otherComments: null });
  }

  hasId3Tags(): { v1: boolean; v2: boolean } {
    this.checkNotDestroyed();
    return fields.hasId3Tags(this.data);
  }

  holds(what: HeldMetadata): boolean {
    this.checkNotDestroyed();
    return liveHolds(this.state.wasi, this.live, what);
  }

  stripId3Tags(opts: { v1: boolean; v2: boolean }): boolean {
    this.checkNotDestroyed();
    const changed = runTagRemoval(
      () => this.getFormat(),
      () => this.edit(() => stripLiveId3Tags(this.state.wasi, this.live, opts)),
    );
    if (changed) markEdited(this.state);
    return true;
  }

  getRatings(): { rating: number; email: string; counter: number }[] {
    this.checkNotDestroyed();
    return fields.getRatings(this.data);
  }

  setRatings(
    ratings: { rating: number; email?: string; counter?: number }[],
  ): boolean {
    this.checkNotDestroyed();
    const normalized = ratings.map((entry) => ({
      rating: entry.rating,
      email: entry.email ?? "",
      counter: entry.counter ?? 0,
    }));
    return this.applyStructured("setRatings", { ratings: normalized });
  }

  getLyrics(): RawLyrics[] {
    this.checkNotDestroyed();
    return fields.getLyrics(this.data);
  }

  setLyrics(lyrics: RawLyrics[]): boolean {
    this.checkNotDestroyed();
    const mp4 = isMp4(this.state);
    const texts = lyrics
      .map((lyric) => lyric.text)
      .filter((text) => !mp4 || text !== "");
    this.setProperties({ LYRICS: texts });
    return true;
  }

  getId3v2Frames(id: string): RawId3v2Frame[] {
    this.checkNotDestroyed();
    return readLiveId3v2Frames(this.state.wasi, this.live, id);
  }

  setId3v2Frames(id: string, data: Uint8Array[]): boolean {
    this.checkNotDestroyed();
    const bodies = data.map((entry) => new Uint8Array(entry));
    // Apply only this ID's mutation: replaying a map of pending IDs would
    // re-apply an earlier removal after a later typed write, deleting the new
    // value.
    return this.applyStructured("setId3v2Frames", {
      id3v2Frames: { [id]: bodies },
    });
  }

  removeId3v2Frames(id: string): boolean {
    this.checkNotDestroyed();
    return this.setId3v2Frames(id, []);
  }

  invalidate(): void {
    invalidateHandle(this.state);
  }

  destroy(): void {
    destroy(this.state);
    this.destroyed = true;
  }

  /** Run an edit of the live file. One that breaks off leaves it invalid. */
  private edit<T>(run: () => T): T {
    try {
      return run();
    } catch (error) {
      if (isTagLibError(error) && mayBeHalfDone(error)) {
        invalidateHandle(this.state);
      }
      throw error;
    }
  }

  /** Apply a structured channel and invalidate the read cache. */
  private applyStructured(
    method: keyof HandleMutations,
    data: Record<string, unknown>,
  ): boolean {
    this.edit(() =>
      applyLiveStructuredWrite(
        this.state.wasi,
        this.live,
        data,
        refusableArgument(method),
      ),
    );
    markEdited(this.state);
    return true;
  }
}
