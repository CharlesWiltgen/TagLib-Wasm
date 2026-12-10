import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import type {
  AudioProperties,
  FileType,
  MP4FreeformItem,
  OpenOptions,
  PropertyMap,
} from "../types.ts";
import {
  fromTagLibKey,
  remapKeysFromTagLib,
  toTagLibKey,
} from "../constants/properties.ts";
import { MetadataError } from "../errors.ts";
import type { MutableTag } from "./mutable-tag.ts";
import type { TypedAudioFile } from "./audio-file-interface.ts";
import { buildMutableTag } from "./mutable-tag-impl.ts";
import {
  setPropertiesOnHandle,
  setPropertyOnHandle,
} from "./audio-file-property-writes.ts";
import {
  getMP4FreeformItemsFromHandle,
  getMP4ItemFromHandle,
  removeMP4ItemFromHandle,
  setMP4FreeformItemsOnHandle,
  setMP4ItemOnHandle,
} from "./audio-file-mp4-items.ts";
import { registerAutoDispose, unregisterAutoDispose } from "./auto-dispose.ts";

// Lyrics (ID3v2 USLT / Vorbis LYRICS) is a structured field surfaced through the
// dedicated get/setLyrics() accessor, like pictures/ratings/chapters. It is
// excluded from the text properties() map AND preserved across a text-only
// setProperties, so get/setLyrics() is the single canonical owner and a
// read-modify-write (applyTags) can never drop it. On Emscripten lyrics ride the
// Embind PropertyMap; on WASI they live in tagData (already hidden via
// INTERNAL_KEYS), so the WASI paths below are no-ops.
const LYRICS_PROPERTY_KEY = "lyrics"; // camelCase
const LYRICS_WIRE_KEY = toTagLibKey(LYRICS_PROPERTY_KEY); // "LYRICS"

const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

/**
 * Base implementation with core read/property operations.
 * Extended by AudioFileSurface (tag surfaces) and AudioFileImpl (save/state).
 *
 * @internal Not exported from the public API.
 */
export abstract class BaseAudioFileImpl {
  protected fileHandle: WasmFileHandle | null;
  protected cachedAudioProperties: AudioProperties | null = null;
  protected readonly sourcePath: string | undefined;
  protected readonly originalSource:
    | string
    | Uint8Array
    | ArrayBuffer
    | File
    | undefined;
  /** Fixed at load: saveToFile() never reloads the handle. */
  protected readonly isPartiallyLoaded: boolean;
  protected readonly partialLoadOptions: OpenOptions | undefined;
  /**
   * Text-property wire keys the partial source holds: those in the header at
   * load, refreshed when a save rewrites the source in place. Undefined if full.
   */
  protected partialSourceKeys: ReadonlySet<string> | undefined;

  constructor(
    protected readonly module: TagLibModule,
    fileHandle: WasmFileHandle,
    sourcePath?: string,
    originalSource?: string | Uint8Array | ArrayBuffer | File,
    isPartiallyLoaded: boolean = false,
    partialLoadOptions?: OpenOptions,
  ) {
    this.fileHandle = fileHandle;
    this.sourcePath = sourcePath;
    this.originalSource = originalSource;
    this.isPartiallyLoaded = isPartiallyLoaded;
    this.partialLoadOptions = partialLoadOptions;
    this.partialSourceKeys = isPartiallyLoaded
      ? new Set(Object.keys(fileHandle.getProperties()))
      : undefined;
    // taglib-t4sn: best-effort release when the wrapper is dropped without an
    // explicit dispose(). dispose() unregisters, so this only fires for
    // forgetful callers.
    registerAutoDispose(this, fileHandle);
  }

  /**
   * Wire-key text properties the partial source holds but the handle no longer
   * does — the user deleted them. The partial-load reconstruct subtracts these
   * from its preserve-the-original merge so a deletion persists without wiping
   * frames beyond the loaded header (taglib-d14). Lyrics are excluded (they ride
   * their own reconstruct path); empty for a full load.
   */
  protected partialDeletedPropertyKeys(): ReadonlySet<string> {
    if (!this.partialSourceKeys) return EMPTY_KEY_SET;
    const current = new Set(Object.keys(this.handle.getProperties()));
    const deleted = new Set<string>();
    for (const key of this.partialSourceKeys) {
      if (key !== LYRICS_WIRE_KEY && !current.has(key)) deleted.add(key);
    }
    return deleted;
  }

  protected get handle(): WasmFileHandle {
    if (!this.fileHandle) {
      throw new MetadataError("read", "File handle has been disposed");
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
    return buildMutableTag(this.handle);
  }

  audioProperties(): AudioProperties | undefined {
    this.cachedAudioProperties ??= this.handle.getAudioProperties() ?? null;
    return this.cachedAudioProperties ?? undefined;
  }

  properties(): PropertyMap {
    const remapped = remapKeysFromTagLib(this.handle.getProperties());
    delete (remapped as Record<string, unknown>)[LYRICS_PROPERTY_KEY];
    return remapped;
  }

  setProperties(properties: PropertyMap): void {
    setPropertiesOnHandle(this.handle, properties);
  }

  getProperty(key: string): string[] | undefined {
    // Alias wire keys normalize to canonical, matching setProperty (taglib-7ru2).
    const wireKey = toTagLibKey(fromTagLibKey(key));
    // Tag reads are arrays (taglib-sip2): the map is the wire shape, so this
    // returns ALL values for the key; `undefined` means absent. The scalar
    // convenience lives in the typed accessors (tag().title). Materializing
    // the map per call is consistent with the Simple family's read path.
    const values = this.handle
      .getProperties()
      [wireKey]?.filter((v) => v !== "");
    if (values !== undefined && values.length > 0) return values;
    // MP4 only: this is the sole format whose PropertyMap key can differ from our
    // wire key, and materializing the whole map on every miss would otherwise
    // turn N absent-property probes into N full map builds — but the direct
    // lookup above already materialized, so the fallback is cheap here. A
    // direct wire-key lookup can miss when the format keys the field
    // differently: MP4 reports the `Acoustid Fingerprint` atom as
    // "ACOUSTID FINGERPRINT" (space) while our wire key — correct for Vorbis —
    // is ACOUSTID_FINGERPRINT (underscore). properties() goes through the full
    // key remap, which resolves both, so fall back to it on a miss (taglib-bnhl).
    // Empty strings are dropped throughout ("cleared" reads as absent,
    // taglib-yc1x).
    if (!this.isMP4()) return undefined;
    const remapped = (this.properties() as Record<string, string[]>)[
      key
    ]?.filter((v) => v !== "");
    return remapped !== undefined && remapped.length > 0 ? remapped : undefined;
  }

  setProperty(key: string, value: string): void {
    setPropertyOnHandle(this.handle, key, value);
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

  getMP4FreeformItems(): MP4FreeformItem[] {
    return getMP4FreeformItemsFromHandle(this.handle, this.getFormat());
  }

  setMP4FreeformItems(items: readonly MP4FreeformItem[]): void {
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
      this.cachedAudioProperties = null;
    }
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
