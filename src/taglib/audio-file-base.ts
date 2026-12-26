import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import type {
  AudioProperties,
  FileType,
  MP4FreeformItem,
  MP4FreeformItemList,
  PropertyInput,
  PropertyMap,
  PropertyWriteOptions,
  TagWriteResult,
} from "../types.ts";
import {
  canonicalPropertyKey,
  fromTagLibKey,
  remapKeysFromTagLib,
} from "../constants/properties.ts";
import { isWriteBack } from "../utils/same-value.ts";
import { fieldsOfOtherAudio, propertyValuesFor } from "./property-merge.ts";
import { invalidArgument } from "../errors/argument-error.ts";
import { taglibError } from "../errors/base.ts";
import type { MutableTag } from "./mutable-tag.ts";
import type { AudioFile, TypedAudioFile } from "./audio-file-interface.ts";
import { buildMutableTag } from "./mutable-tag-impl.ts";
import {
  getMP4FreeformItemsFromHandle,
  getMP4ItemFromHandle,
  removeMP4ItemFromHandle,
  setMP4FreeformItemsOnHandle,
  setMP4ItemOnHandle,
} from "./audio-file-mp4-items.ts";
import { registerAutoDispose, unregisterAutoDispose } from "./auto-dispose.ts";
import { disposable, dispose } from "../utils/dispose.ts";

// Lyrics (ID3v2 USLT / Vorbis LYRICS) is a structured field surfaced through the
// dedicated get/setLyrics() accessor, like pictures/ratings/chapters, and is
// hidden from the public properties() map.
const LYRICS_PROPERTY_KEY = "lyrics"; // camelCase

/**
 * Base implementation with core read/property operations.
 * Extended by AudioFileSurface (tag surfaces) and AudioFileImpl (save/state).
 *
 * @internal Not exported from the public API.
 */
export abstract class BaseAudioFileImpl {
  protected fileHandle: WasmFileHandle | null;
  protected readonly sourcePath: string | undefined;
  protected readonly originalSource:
    | string
    | Uint8Array
    | ArrayBuffer
    | File
    | undefined;

  constructor(
    protected readonly module: TagLibModule,
    fileHandle: WasmFileHandle,
    sourcePath?: string,
    originalSource?: string | Uint8Array | ArrayBuffer | File,
  ) {
    this.fileHandle = fileHandle;
    this.sourcePath = sourcePath;
    this.originalSource = originalSource;
    disposable(this);
    // taglib-t4sn: best-effort release when the wrapper is dropped without an
    // explicit dispose(). dispose() unregisters, so this only fires for
    // forgetful callers.
    registerAutoDispose(this, fileHandle);
  }

  protected get handle(): WasmFileHandle {
    if (!this.fileHandle) {
      throw taglibError("HANDLE_DISPOSED", "dispose() was called", {});
    }
    return this.fileHandle;
  }

  getFormat(): FileType {
    return this.handle.getFormat() as FileType;
  }

  isFormat<F extends FileType>(format: F): this is TypedAudioFile<F> {
    return this.getFormat() === format;
  }

  tag(): MutableTag {
    return buildMutableTag(this.handle, this);
  }

  audioProperties(): AudioProperties | undefined {
    return this.handle.getAudioProperties() ?? undefined;
  }

  properties(): PropertyMap {
    const texts = Object.entries(this.handle.getProperties()).filter(
      ([, values]) => values.length > 0,
    );
    const remapped = remapKeysFromTagLib(Object.fromEntries(texts));
    delete (remapped as Record<string, unknown>)[LYRICS_PROPERTY_KEY];
    return remapped;
  }

  /**
   * @internal The native key of every property `file` stores, also of one
   * without text, which `properties()` leaves out.
   */
  static storedPropertyKeys(file: AudioFile): string[] {
    return file instanceof BaseAudioFileImpl
      ? Object.keys(file.handle.getProperties())
      : Object.keys(file.properties());
  }

  /**
   * @internal Remove the broadcast data, also where no read shows it, and a FLAC's
   * Vorbis comments behind the first, and a WAV's INFO text that no read shows.
   */
  static removeBlocks(file: AudioFile): void {
    if (!(file instanceof BaseAudioFileImpl)) return;
    const { handle } = file;
    if (handle.holds("otherComments")) handle.removeOtherComments();
    if (handle.holds("bext")) handle.setBextData(null);
    if (handle.holds("ixml")) handle.setIxml(null);
  }

  setProperties(
    properties: PropertyInput,
    options?: PropertyWriteOptions,
  ): TagWriteResult {
    // Keys go through as the caller spelled them: toNativePropertyPatch
    // resolves them, and needs every spelling to settle one named twice.
    const leave = fieldsOfOtherAudio(properties, () =>
      this.handle.getProperties(),
    );
    return this.handle.setProperties(properties, { ...options, leave });
  }

  getProperty(key: string): string[] | undefined {
    // Read by the same field identity the write path uses, against the native
    // wire map so an alias spelling (ALBUM ARTIST, ORGANIZATION, ...) resolves
    // identically on reads and removal.
    const values = propertyValuesFor(this.handle.getProperties(), key);
    return values !== undefined && values.length > 0 ? values : undefined;
  }

  setProperty(key: string, value: string | boolean | number): void {
    // One value contract before dispatch: the raw PropertyMap stores strings,
    // so a typed write converts booleans to TagLib's canonical "1"/"0" wire
    // spelling (which MP4's Bool cpil handler also reads as truthy) instead of
    // letting each backend stringify the JS value differently.
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !Number.isFinite(value)
    ) {
      throw invalidArgument(
        "value",
        `The value of ${key} must be a string, a boolean or a finite number: got ${value === null ? "null" : typeof value}`,
        { operation: "write" },
      );
    }
    const wire =
      typeof value === "boolean" ? (value ? "1" : "0") : String(value);
    this.handle.setProperty(canonicalPropertyKey(key), wire);
  }

  /**
   * The empty-string clearing contract, named (taglib-qyw2): both backends
   * remove the property when the written value is empty, and setProperty's
   * wire-key normalization + MP4 freeform atom-name handling apply unchanged.
   */
  removeProperty(key: string): void {
    this.setProperty(key, "");
  }

  isMP4(): boolean {
    return this.handle.isMP4();
  }

  getMP4Item(key: string): string | undefined {
    return getMP4ItemFromHandle(this.handle, this.getFormat(), key);
  }

  setMP4Item(key: string, value: string): void {
    setMP4ItemOnHandle(this.handle, this.getFormat(), key, value);
  }

  removeMP4Item(key: string): void {
    removeMP4ItemFromHandle(this.handle, this.getFormat(), key);
  }

  getMP4FreeformItems(): MP4FreeformItemList {
    return getMP4FreeformItemsFromHandle(this.handle, this.getFormat());
  }

  setMP4FreeformItems(items: readonly MP4FreeformItem[]): void {
    if (isWriteBack(items, () => this.getMP4FreeformItems())) return;
    setMP4FreeformItemsOnHandle(this.handle, this.getFormat(), items);
  }

  isValid(): boolean {
    return this.handle.isValid();
  }

  dispose(): void {
    unregisterAutoDispose(this);
    if (this.fileHandle) {
      this.fileHandle.destroy();
      this.fileHandle = null;
    }
  }

  [dispose](): void {
    this.dispose();
  }
}
