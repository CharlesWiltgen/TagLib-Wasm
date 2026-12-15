/**
 * The WASI live handle's write engine.
 *
 * It is the same model the Embind adapter runs: an MP4 property write is a
 * DELTA the native MP4 property writer applies (the live item map + TagLib's
 * ItemFactory are the authority), and every other format is a physical-owner
 * delta. Exact MP4 item operations go straight to the native atom verb.
 */

import type { BasicTagData } from "../../types/tags.ts";
import type { RawLyrics } from "../../wasm.ts";
import { fromTagLibKey, toTagLibKey } from "../../constants/properties.ts";
import { basicTagWriteEntries } from "../../taglib/mp4-atom-writes.ts";
import type { MP4PropertyWriteKind } from "../../taglib/mp4-item-names.ts";
import {
  mp4PropertyWriteFields,
  propertyWriteDelta,
} from "../../taglib/live-property-encoding.ts";

/** The primitives the engine needs; the live handle implements them. */
export interface LiveWriteHost {
  isMP4(): boolean;
  applyMP4PropertyFields(fields: Record<string, string[]>): void;
  /** The file's text properties under their original key spellings. */
  getRawProperties(): Record<string, string[]>;
  /** Apply one non-MP4 PropertyMap delta through the owner dispatcher. */
  mergeProperties(next: Record<string, string[]>): void;
  /** Typed basic-tag setters, in WASI's order. */
  writeTyped(data: Partial<BasicTagData>): void;
  /** Guard-aware comment write (PropertyMap, typed mirror, guards). */
  writeComment(value: string): void;
}

export interface LiveWriteEngine {
  writeProperty(key: string, value: string): void;
  setTagData(data: Partial<BasicTagData>): void;
  setProperties(update: Record<string, string[]>): void;
  setLyrics(lyrics: RawLyrics[]): void;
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
): void {
  host.mergeProperties(propertyWriteDelta(update, host.getRawProperties()));
}

export function createLiveWriteEngine(host: LiveWriteHost): LiveWriteEngine {
  /** Apply one MP4 property delta through the native property writer. */
  const applyMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: MP4PropertyWriteKind,
  ): void => {
    host.applyMP4PropertyFields(mp4PropertyWriteFields(entries, kind));
  };

  const writeProperty = (key: string, value: string): void => {
    const wireKey = toTagLibKey(fromTagLibKey(key));
    const entries: Record<string, string[]> = {
      [wireKey]: value === "" ? [] : [value],
    };
    if (host.isMP4()) {
      applyMp4Write(entries, "singleProperty");
      return;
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
      host.writeTyped({ [camel]: value });
      return;
    }
    if (wireKey === "COMMENT") {
      host.writeComment(value);
      return;
    }
    mergeProperties(host, entries);
  };

  const setTagData = (data: Partial<BasicTagData>): void => {
    const { entries } = basicTagWriteEntries(data);
    const keys = Object.keys(entries);
    const kind: MP4PropertyWriteKind =
      keys.length === 1 && keys[0] === "comment" ? "comment" : "typedSetter";
    if (host.isMP4()) {
      applyMp4Write(entries, kind);
      return;
    }
    host.writeTyped(data);
  };

  const setProperties = (update: Record<string, string[]>): void => {
    if (Object.keys(update).length === 0) return; // A merge of nothing.
    if (host.isMP4()) {
      applyMp4Write(update, "propertyMap");
      return;
    }
    mergeProperties(host, update);
  };

  const setLyrics = (lyrics: RawLyrics[]): void => {
    const mp4 = host.isMP4();
    const texts = lyrics
      .map((lyric) => lyric.text)
      .filter((text) => !mp4 || text !== "");
    if (mp4) {
      applyMp4Write({ LYRICS: texts }, "propertyMap");
      return;
    }
    mergeProperties(host, { LYRICS: texts });
  };

  return {
    writeProperty,
    setTagData,
    setProperties,
    setLyrics,
  };
}
