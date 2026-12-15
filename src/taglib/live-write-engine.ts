/**
 * Shared write engine for both live adapters.
 *
 * An MP4 property write is a DELTA the native MP4 property writer applies (the
 * live item map + TagLib's ItemFactory are the authority), and every other
 * format is a physical-owner delta. Exact MP4 item operations go straight to
 * the native atom verb. Each operation reports whether the physical owner
 * accepted it, so a partial handle's journal never records an ignored call.
 */

import type { BasicTagData } from "../types/tags.ts";
import type { RawLyrics } from "../wasm.ts";
import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";
import { basicTagWriteEntries } from "./mp4-atom-writes.ts";
import type { MP4PropertyWriteKind } from "./mp4-item-names.ts";
import {
  mp4PropertyWriteFields,
  propertyWriteDelta,
} from "./live-property-encoding.ts";

/** The primitives the engine needs; the live handle implements them. */
export interface LiveWriteHost {
  isMP4(): boolean;
  applyMP4PropertyFields(fields: Record<string, string[]>): boolean;
  /** The file's text properties under their original key spellings. */
  getRawProperties(): Record<string, string[]>;
  /** Apply one non-MP4 PropertyMap delta through the owner dispatcher. */
  mergeProperties(next: Record<string, string[]>): boolean;
  /** Typed basic-tag setters, in WASI's order. */
  writeTyped(data: Partial<BasicTagData>): boolean;
  /** Comment write through the native property delta. */
  writeComment(value: string): boolean;
}

export interface LiveWriteEngine {
  writeProperty(key: string, value: string): boolean;
  setTagData(data: Partial<BasicTagData>): boolean;
  setProperties(update: Record<string, string[]>): boolean;
  setLyrics(lyrics: RawLyrics[]): boolean;
}

/**
 * Apply one non-MP4 property delta: the named keys change, and every OTHER
 * spelling of an updated field is removed first (taglib-ry0r/7ru2) so an alias
 * cannot survive beside its canonical edit. Untouched fields never ride the
 * message: the C++ side merges the delta into its physical owner
 * (taglib_live_bridge.h), so re-sending the projection here is what let an
 * untouched APEv2/ID3v1 field be overwritten and forced the caller to
 * re-inject lyrics the replace-style map write would otherwise drop.
 */
function mergeProperties(
  host: LiveWriteHost,
  update: Record<string, string[]>,
): boolean {
  return host.mergeProperties(
    propertyWriteDelta(update, host.getRawProperties()),
  );
}

export function createLiveWriteEngine(host: LiveWriteHost): LiveWriteEngine {
  /** Apply one MP4 property delta through the native property writer. */
  const applyMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: MP4PropertyWriteKind,
  ): boolean =>
    host.applyMP4PropertyFields(mp4PropertyWriteFields(entries, kind));

  const writeProperty = (key: string, value: string): boolean => {
    const wireKey = toTagLibKey(fromTagLibKey(key));
    const entries: Record<string, string[]> = {
      [wireKey]: value === "" ? [] : [value],
    };
    if (host.isMP4()) {
      return applyMp4Write(entries, "singleProperty");
    }
    // A typed single-value write, never a replace-style PropertyMap write: the
    // union projection would copy the primary tag's values into every
    // secondary tag (APEv2/ID3v1) on an unrelated edit.
    const camel = fromTagLibKey(wireKey);
    if (
      camel === "title" ||
      camel === "artist" ||
      camel === "album" ||
      camel === "genre"
    ) {
      return host.writeTyped({ [camel]: value });
    }
    if (wireKey === "COMMENT") {
      return host.writeComment(value);
    }
    return mergeProperties(host, entries);
  };

  const setTagData = (data: Partial<BasicTagData>): boolean => {
    const { entries } = basicTagWriteEntries(data);
    const keys = Object.keys(entries);
    const kind: MP4PropertyWriteKind =
      keys.length === 1 && keys[0] === "comment" ? "comment" : "typedSetter";
    if (host.isMP4()) {
      return applyMp4Write(entries, kind);
    }
    return host.writeTyped(data);
  };

  const setProperties = (update: Record<string, string[]>): boolean => {
    if (Object.keys(update).length === 0) return true; // A merge of nothing.
    if (host.isMP4()) {
      return applyMp4Write(update, "propertyMap");
    }
    return mergeProperties(host, update);
  };

  const setLyrics = (lyrics: RawLyrics[]): boolean => {
    const mp4 = host.isMP4();
    const texts = lyrics
      .map((lyric) => lyric.text)
      .filter((text) => !mp4 || text !== "");
    if (mp4) {
      return applyMp4Write({ LYRICS: texts }, "propertyMap");
    }
    return mergeProperties(host, { LYRICS: texts });
  };

  return {
    writeProperty,
    setTagData,
    setProperties,
    setLyrics,
  };
}
