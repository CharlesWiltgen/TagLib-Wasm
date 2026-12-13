/** Live WASI FileHandle: one parsed TagLib file per handle. */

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
import type { AudioProperties, SaveOptions } from "../../types.ts";
import type { WasiModule } from "./types.ts";
import { WasiExecutionError } from "./types.ts";
import {
  applyDiff as applyHandleDiff,
  destroy,
  diffWith as diffHandles,
  ensureFresh,
  getBuffer,
  type HandleState,
  createHandleState,
  detachBacking,
  invalidate,
  isMp4,
  isValid,
  loadBuffer,
  loadPath,
  markDirty,
  save,
  saveDetached,
} from "./handle-state.ts";
import type { StructuredChannel } from "./tag-keys.ts";
import * as audio from "./audio-properties.ts";
import * as props from "./property-surface.ts";
import * as fields from "./structured-fields.ts";
import * as mp4 from "./mp4-live-reads.ts";
import { groupByAtom, sameGroup } from "../../taglib/mp4-atom-writes.ts";
import { withAtomEdit } from "../../taglib/mp4-atom-edits.ts";
import {
  applyLiveWrite,
  readLiveId3v2Frames,
  setLiveProperties,
  stripLiveId3Tags,
  writeLiveScalar,
} from "./live-io.ts";
import {
  createLiveWriteEngine,
  type LiveWriteEngine,
  type LiveWriteHost,
} from "./live-write-engine.ts";

const encoder = new TextEncoder();

export class WasiFileHandle implements FileHandle {
  private readonly state: HandleState;
  private readonly writes: LiveWriteEngine;
  private destroyed = false;

  constructor(wasiModule: WasiModule) {
    this.state = createHandleState(wasiModule);
    const host: LiveWriteHost = {
      isMP4: () => isMp4(this.state),
      getProperties: () => props.getProperties(ensureFresh(this.state)),
      getRawProperties: () => {
        ensureFresh(this.state);
        return { ...this.state.rawProperties };
      },
      getMP4FreeformItems: () => mp4.freeformItems(ensureFresh(this.state)),
      applyMP4PropertyFields: (writeFields) => {
        applyLiveWrite(this.state.wasi, this.live, writeFields);
        invalidate(this.state);
      },
      applyMP4AtomEdit: (key, type, values) => {
        applyLiveWrite(this.state.wasi, this.live, {
          _mp4AtomEdits: [[key, type, values.map((v) => new Uint8Array(v))]],
        });
        invalidate(this.state);
        return true;
      },
      mergeProperties: (next) => {
        setLiveProperties(this.state.wasi, this.live, next);
        invalidate(this.state);
      },
      getLyrics: () => fields.getLyrics(ensureFresh(this.state)),
      writeTyped: (data) => {
        for (const [field, value] of Object.entries(data)) {
          if (
            !writeLiveScalar(
              this.state.wasi,
              this.live,
              field,
              String(value ?? ""),
            )
          ) {
            // Native settlement drops the parsed file after a failed save;
            // a setter that silently no-ops would edit a handle that cannot
            // reach it.
            throw new WasiExecutionError(
              `Cannot write ${field}: the live handle is no longer valid`,
            );
          }
        }
        invalidate(this.state);
      },
      writeComment: (value) => {
        if (!writeLiveScalar(this.state.wasi, this.live, "comment", value)) {
          throw new WasiExecutionError(
            "Cannot write comment: the live handle is no longer valid",
          );
        }
        invalidate(this.state);
      },
    };
    this.writes = createLiveWriteEngine(host, this.state);
  }

  private get live(): number {
    return this.state.live;
  }

  private get data(): Record<string, unknown> {
    return ensureFresh(this.state);
  }

  private checkNotDestroyed(): void {
    if (this.destroyed) {
      throw new WasiExecutionError("FileHandle has been destroyed");
    }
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

  loadPartial(image: Uint8Array): boolean {
    this.checkNotDestroyed();
    loadBuffer(this.state, image, true);
    return true;
  }

  diffWith(other: FileHandle): Uint8Array {
    this.checkNotDestroyed();
    if (!(other instanceof WasiFileHandle)) {
      throw new WasiExecutionError(
        "Cannot diff handles from different backends",
      );
    }
    return diffHandles(this.state, other.state.live);
  }

  applyDiff(changes: Uint8Array): boolean {
    this.checkNotDestroyed();
    applyHandleDiff(this.state, changes);
    return true;
  }

  /** Copy the path backing into private bytes (save-as prerequisite). */
  detachBacking(): boolean {
    this.checkNotDestroyed();
    if (this.state.live === 0) return false;
    detachBacking(this.state);
    return true;
  }

  /** Save into the private backing without publishing to the origin path. */
  saveDetached(options?: SaveOptions): boolean {
    this.checkNotDestroyed();
    return saveDetached(this.state, options);
  }

  isValid(): boolean {
    this.checkNotDestroyed();
    return isValid(this.state);
  }

  save(options?: SaveOptions): boolean {
    this.checkNotDestroyed();
    return save(this.state, options);
  }

  getBuffer(): Uint8Array {
    this.checkNotDestroyed();
    return getBuffer(this.state);
  }

  getTagData(): BasicTagData {
    this.checkNotDestroyed();
    return props.getBasicTagData(this.data);
  }

  setTagData(data: Partial<BasicTagData>): void {
    this.checkNotDestroyed();
    this.writes.setTagData(data);
  }

  getAudioProperties(): AudioProperties | null {
    this.checkNotDestroyed();
    return audio.getAudioProperties(this.data);
  }

  getFormat(): string {
    this.checkNotDestroyed();
    const parsed = audio.getFormat(this.data, null);
    if (parsed !== "unknown") return parsed;
    // Container-derived detection failed; the head bytes are the fallback.
    // Path-backed handles hold no bytes (getBuffer's empty sentinel), and a
    // failed buffer extraction throws rather than masquerading as empty.
    return audio.getFormat(this.data, getBuffer(this.state));
  }

  isMP4(): boolean {
    this.checkNotDestroyed();
    return isMp4(this.state);
  }

  getProperties(): Record<string, string[]> {
    this.checkNotDestroyed();
    const data = this.data;
    const result = props.getProperties(data);
    const rating = mp4.ratingAtomText(data);
    if (rating !== undefined && this.state.dirty.has("ratings")) {
      result.RATING = [rating];
    }
    return result;
  }

  setProperties(properties: Record<string, string[]>): void {
    this.checkNotDestroyed();
    this.writes.setProperties(properties);
  }

  getProperty(key: string): string {
    this.checkNotDestroyed();
    const data = this.data;
    if (key === "RATING" && this.state.dirty.has("ratings")) {
      const rating = mp4.ratingAtomText(data);
      if (rating !== undefined) return rating;
    }
    return props.getProperty(data, key);
  }

  setProperty(key: string, value: string): void {
    this.checkNotDestroyed();
    this.writes.writeProperty(key, value);
  }

  getMP4Item(key: string): string {
    this.checkNotDestroyed();
    return mp4.getMP4Item(this.data, key);
  }

  setMP4Item(key: string, value: string): void {
    this.checkNotDestroyed();
    if (key === "rtng") {
      this.writes.writeProperty("ITUNESADVISORY", value);
      return;
    }
    this.applyAtomEdit(key, 1, value === "" ? [] : [encoder.encode(value)]);
  }

  hasMP4Item(key: string): boolean {
    this.checkNotDestroyed();
    return mp4.hasMP4Item(this.data, key);
  }

  removeMP4Item(key: string): void {
    this.checkNotDestroyed();
    if (key === "rtng") {
      this.writes.writeProperty("ITUNESADVISORY", "");
      return;
    }
    const existing = mp4
      .freeformItems(this.data)
      .find((item) => `----:${item.mean}:${item.name}` === key);
    this.applyAtomEdit(key, existing?.type ?? 1, []);
  }

  getMP4FreeformItems(): RawMP4FreeformItem[] {
    this.checkNotDestroyed();
    return mp4.freeformItems(this.data);
  }

  setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): void {
    this.checkNotDestroyed();
    const previous = groupByAtom(this.getMP4FreeformItems());
    const next = groupByAtom(items);
    for (const atom of new Set([...previous.keys(), ...next.keys()])) {
      const was = previous.get(atom) ?? [];
      const now = next.get(atom) ?? [];
      if (sameGroup(was, now)) continue;
      const type = now[0]?.type ?? was[0]?.type ?? 1;
      const values = now.map((item) => new Uint8Array(item.value));
      this.applyAtomEdit(atom, type, values);
    }
  }

  getPictures(): RawPicture[] {
    this.checkNotDestroyed();
    return fields.getPictures(this.data);
  }

  setPictures(pictures: RawPicture[]): void {
    this.checkNotDestroyed();
    this.applyStructured("pictures", { pictures });
  }

  addPicture(picture: RawPicture): void {
    this.checkNotDestroyed();
    this.setPictures([...this.getPictures(), picture]);
  }

  removePictures(): void {
    this.checkNotDestroyed();
    this.setPictures([]);
  }

  getChapters(): RawChapter[] {
    this.checkNotDestroyed();
    return fields.getChapters(this.data);
  }

  setChapters(chapters: RawChapter[], mp4ChapterStyle: string): void {
    this.checkNotDestroyed();
    this.applyStructured("chapters", {
      chapters,
      _mp4ChapterStyle: mp4ChapterStyle,
    });
  }

  getSynchronizedLyrics(): RawSynchronizedLyrics[] {
    this.checkNotDestroyed();
    return fields.getSynchronizedLyrics(this.data);
  }

  setSynchronizedLyrics(entries: RawSynchronizedLyrics[]): void {
    this.checkNotDestroyed();
    this.applyStructured("synchronizedLyrics", { synchronizedLyrics: entries });
  }

  getEventTimingCodes(): RawEventTimingCodes | undefined {
    this.checkNotDestroyed();
    return fields.getEventTimingCodes(this.data);
  }

  setEventTimingCodes(codes: RawEventTimingCodes | null): void {
    this.checkNotDestroyed();
    this.applyStructured("eventTimingCodes", { eventTimingCodes: codes });
  }

  getBextData(): Uint8Array | undefined {
    this.checkNotDestroyed();
    return fields.getBextData(this.data);
  }

  setBextData(data: Uint8Array | null): void {
    this.checkNotDestroyed();
    this.applyStructured("bextData", { bextData: data });
  }

  getIxml(): string | undefined {
    this.checkNotDestroyed();
    return fields.getIxml(this.data);
  }

  setIxml(data: string | null): void {
    this.checkNotDestroyed();
    this.applyStructured("ixml", { ixml: data });
  }

  hasId3Tags(): { v1: boolean; v2: boolean } {
    this.checkNotDestroyed();
    return fields.hasId3Tags(this.data);
  }

  stripId3Tags(opts: { v1: boolean; v2: boolean }): void {
    this.checkNotDestroyed();
    stripLiveId3Tags(this.state.wasi, this.live, opts);
    const prior = this.state.stripId3;
    this.state.stripId3 = {
      v1: (prior?.v1 ?? false) || opts.v1,
      v2: (prior?.v2 ?? false) || opts.v2,
    };
    invalidate(this.state);
  }

  getRatings(): { rating: number; email: string; counter: number }[] {
    this.checkNotDestroyed();
    return fields.getRatings(this.data);
  }

  setRatings(
    ratings: { rating: number; email?: string; counter?: number }[],
  ): void {
    this.checkNotDestroyed();
    const normalized = ratings.map((entry) => ({
      rating: entry.rating,
      email: entry.email ?? "",
      counter: entry.counter ?? 0,
    }));
    // The ratings channel is authoritative: a pending RATING atom edit is
    // dropped and the channel's write mirrors the atom in C++.
    if (this.state.atomEdits.has("----:com.apple.iTunes:RATING")) {
      const next = new Map(this.state.atomEdits);
      next.delete("----:com.apple.iTunes:RATING");
      this.state.atomEdits = next;
    }
    applyLiveWrite(this.state.wasi, this.live, { ratings: normalized });
    markDirty(this.state, "ratings");
  }

  getLyrics(): RawLyrics[] {
    this.checkNotDestroyed();
    return fields.getLyrics(this.data);
  }

  setLyrics(lyrics: RawLyrics[]): void {
    this.checkNotDestroyed();
    this.writes.setLyrics(lyrics);
  }

  getId3v2Frames(id: string): RawId3v2Frame[] {
    this.checkNotDestroyed();
    return readLiveId3v2Frames(this.state.wasi, this.live, id);
  }

  setId3v2Frames(id: string, data: Uint8Array[]): void {
    this.checkNotDestroyed();
    const bodies = data.map((entry) => new Uint8Array(entry));
    // Apply only this ID's mutation: replaying a map of pending IDs would
    // re-apply an earlier removal after a later typed write, deleting the new
    // value.
    applyLiveWrite(this.state.wasi, this.live, {
      id3v2Frames: { [id]: bodies },
    });
    invalidate(this.state);
  }

  removeId3v2Frames(id: string): void {
    this.checkNotDestroyed();
    this.setId3v2Frames(id, []);
  }

  destroy(): void {
    destroy(this.state);
    this.destroyed = true;
  }

  /** Apply one exact atom edit to the live tag, then record it. */
  private applyAtomEdit(
    key: string,
    type: number,
    values: readonly Uint8Array[],
  ): void {
    applyLiveWrite(this.state.wasi, this.live, {
      _mp4AtomEdits: [[key, type, values.map((v) => new Uint8Array(v))]],
    });
    this.state.atomEdits = withAtomEdit(this.state.atomEdits, {
      key,
      type,
      values,
    });
    invalidate(this.state);
  }

  /** Apply a structured channel and mark it dirty for the current write. */
  private applyStructured(
    channel: StructuredChannel,
    data: Record<string, unknown>,
  ): void {
    applyLiveWrite(this.state.wasi, this.live, data);
    markDirty(this.state, channel);
  }
}
