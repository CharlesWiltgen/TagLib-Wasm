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
import type { AudioProperties, SaveOptions } from "../../types.ts";
import type { WasiModule } from "./types.ts";
import { WasiExecutionError } from "./types.ts";
import {
  createHandleState,
  destroy,
  getBuffer,
  type HandleState,
  isValid,
  loadBuffer,
  loadPath,
  markDirty,
  markFieldsEdited,
  save,
} from "./handle-state.ts";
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
    return props.getBasicTagData(this.state.tagData);
  }

  setTagData(data: Partial<BasicTagData>): void {
    this.checkNotDestroyed();
    this.state.tagData = props.setBasicTagData(this.state.tagData, data);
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
    return props.getProperties(this.state.tagData);
  }

  setProperties(properties: Record<string, string[]>): void {
    this.checkNotDestroyed();
    markFieldsEdited(this.state, Object.keys(properties));
    let next = props.setProperties(this.state.tagData, properties);
    if (audio.isMP4(this.state.tagData, this.state.fileData)) {
      for (const [key, values] of Object.entries(properties)) {
        next = mp4.mirrorFreeformPropertyWrite(next, key, values);
      }
    }
    this.state.tagData = next;
  }

  getProperty(key: string): string {
    this.checkNotDestroyed();
    return props.getProperty(this.state.tagData, key);
  }

  setProperty(key: string, value: string): void {
    this.checkNotDestroyed();
    markFieldsEdited(this.state, [key]);
    let next = props.setProperty(this.state.tagData, key, value);
    if (audio.isMP4(this.state.tagData, this.state.fileData)) {
      next = mp4.mirrorFreeformPropertyWrite(
        next,
        key,
        value === "" ? [] : [value],
      );
    }
    this.state.tagData = next;
  }

  getMP4Item(key: string): string {
    this.checkNotDestroyed();
    return mp4.getMP4Item(this.state.tagData, key);
  }

  setMP4Item(key: string, value: string): void {
    this.checkNotDestroyed();
    markFieldsEdited(this.state, [mp4.mp4ItemPropertyKey(key)]);
    this.state.tagData = mp4.setMP4Item(this.state.tagData, key, value);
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
    markFieldsEdited(this.state, [mp4.mp4ItemPropertyKey(key)]);
    this.state.tagData = mp4.removeMP4Item(this.state.tagData, key);
  }

  getMP4FreeformItems(): RawMP4FreeformItem[] {
    this.checkNotDestroyed();
    return mp4.getMP4FreeformItems(this.state.tagData);
  }

  setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): void {
    this.checkNotDestroyed();
    markFieldsEdited(
      this.state,
      items.map((i) => mp4.mp4ItemPropertyKey(`----:${i.mean}:${i.name}`)),
    );
    this.state.tagData = mp4.setMP4FreeformItems(this.state.tagData, items);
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

  getRatings(): { rating: number; email: string; counter: number }[] {
    this.checkNotDestroyed();
    return fields.getRatings(this.state.tagData);
  }

  setRatings(
    ratings: { rating: number; email?: string; counter?: number }[],
  ): void {
    this.checkNotDestroyed();
    this.state.tagData = fields.setRatings(this.state.tagData, ratings);
    markDirty(this.state, "ratings");
  }

  getLyrics(): RawLyrics[] {
    this.checkNotDestroyed();
    return fields.getLyrics(this.state.tagData);
  }

  setLyrics(lyrics: RawLyrics[]): void {
    this.checkNotDestroyed();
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

  destroy(): void {
    destroy(this.state);
    this.destroyed = true;
  }
}
