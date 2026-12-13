/**
 * The WASI live handle's write engine.
 *
 * It is the same model the Embind adapter runs: a property write is a DELTA
 * for MP4 (written fields plus exact atom edits) and a merged full-map write
 * for every other format. The planner (`planPropertyWrite`) is shared, so the
 * two backends cannot drift on which atoms a write drops, creates or restores.
 *
 * The difference is the backend under it: Embind applies through its C++
 * primitives synchronously, WASI sends the same values to its live handle.
 */

import type { BasicTagData, RawMP4FreeformItem } from "../../types/tags.ts";
import type { RawLyrics } from "../../wasm.ts";
import { MetadataError } from "../../errors/classes.ts";
import { fromTagLibKey, toTagLibKey } from "../../constants/properties.ts";
import {
  canonicalField,
  propertyWriteDrops,
  type AtomEditLog,
  type PropertyWriteKind,
} from "../../taglib/mp4-atom-edits.ts";
import {
  basicTagWriteEntries,
  foldedPairWrites,
} from "../../taglib/mp4-atom-writes.ts";
import {
  planPropertyWrite,
  type PlannedPropertyWrite,
} from "../../taglib/mp4-property-plan.ts";
import { MP4_ITEM_NAMES_KEY } from "../../taglib/mp4-item-names.ts";
import type { HandleState } from "./handle-state.ts";

/** The primitives the engine needs; the live handle implements them. */
export interface LiveWriteHost {
  isMP4(): boolean;
  getProperties(): Record<string, string[]>;
  getMP4FreeformItems(): RawMP4FreeformItem[];
  applyMP4PropertyFields(fields: Record<string, string[]>): void;
  applyMP4AtomEdit(
    key: string,
    type: number,
    values: readonly Uint8Array[],
  ): boolean;
  /** The file's text properties under their original key spellings. */
  getRawProperties(): Record<string, string[]>;
  /** Replace-style write of a merged non-MP4 PropertyMap. */
  mergeProperties(next: Record<string, string[]>): void;
  /** The current unsynchronized lyrics (the hidden LYRICS property). */
  getLyrics(): RawLyrics[];
  /** Typed basic-tag setters, in WASI's order. */
  writeTyped(data: Partial<BasicTagData>): void;
  /** Guard-aware comment write (PropertyMap, typed mirror, guards). */
  writeComment(value: string): void;
}

export interface LiveWriteEngine {
  recordWrite(
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): PlannedPropertyWrite | undefined;
  applyMp4Write(
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): void;
  writeProperty(key: string, value: string): void;
  setTagData(data: Partial<BasicTagData>): void;
  setProperties(update: Record<string, string[]>): void;
  setLyrics(lyrics: RawLyrics[]): void;
}

/** Atom types from the live freeform list plus pending exact writes. */
function atomTypes(host: LiveWriteHost, log: AtomEditLog): Map<string, number> {
  const types = new Map<string, number>();
  for (const item of host.getMP4FreeformItems()) {
    types.set(`----:${item.mean}:${item.name}`, item.type);
  }
  for (const [key, edit] of log) {
    if (edit.values.length > 0 || !types.has(key)) types.set(key, edit.type);
  }
  return types;
}

/** The raw numerator each total field pairs with in the int-pair fold. */
const PAIR_RAW_KEY: Readonly<Record<string, string>> = {
  TRACKTOTAL: "TRACKNUMBER",
  DISCTOTAL: "DISCNUMBER",
};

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
  const delta: Record<string, string[]> = { ...update };
  const updatedFields = new Set(Object.keys(update).map(canonicalField));
  // The keys this message already writes, as they will reach the C++ map.
  // A projection spelling that encodes to one of them IS that entry (the
  // projection uses wire keys, the update may use camel ones); emitting a
  // second [] entry would collide and win.
  const writtenKeys = new Set(
    Object.keys(update).map((key) => toTagLibKey(key)),
  );
  for (const key of Object.keys(host.getRawProperties())) {
    if (!updatedFields.has(canonicalField(key))) continue;
    if (writtenKeys.has(toTagLibKey(key))) continue;
    delta[key] = [];
  }
  host.mergeProperties(delta);
}

function assertAtomEdit(edited: boolean, key: string): void {
  if (!edited) {
    throw new MetadataError(
      "write",
      `MP4 atom "${key}" cannot be represented as a string item`,
    );
  }
}

export function createLiveWriteEngine(
  host: LiveWriteHost,
  state: HandleState,
): LiveWriteEngine {
  /**
   * Plan the exact-atom delta without applying it: pending edits the write
   * supersedes are dropped, and the effects apply last.
   */
  const recordWrite = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): PlannedPropertyWrite | undefined => {
    let folded: ReadonlyMap<string, readonly string[] | null>;
    let plan: PlannedPropertyWrite | undefined;
    if (host.isMP4()) {
      plan = planPropertyWrite(
        { _mp4Freeform: host.getMP4FreeformItems() },
        state.atomEdits,
        { kind, entries },
      );
      state.atomEdits = plan.log;
      folded = plan.folded;
    } else {
      let nextLog = state.atomEdits;
      if (nextLog.size > 0) {
        const fields = Object.keys(entries);
        const drops = propertyWriteDrops(
          nextLog,
          { kind, fields },
          atomTypes(host, nextLog),
          entries,
        );
        if (drops.replaced.size > 0) {
          const next = new Map(nextLog);
          for (const atom of drops.replaced) next.delete(atom);
          nextLog = next;
        }
      }
      folded = foldedPairWrites(state.atomEdits, nextLog, entries);
      state.atomEdits = nextLog;
    }
    return plan;
  };

  /**
   * Apply one MP4 property delta: the written fields through the per-field
   * primitive, then the exact atom edits last.
   */
  const applyMp4Write = (
    entries: Readonly<Record<string, readonly string[] | undefined>>,
    kind: PropertyWriteKind,
  ): void => {
    const plan = recordWrite(entries, kind);
    const fields: Record<string, string[]> = {};
    for (const [key, values] of Object.entries(entries)) {
      if (key === MP4_ITEM_NAMES_KEY) continue;
      fields[toTagLibKey(fromTagLibKey(key))] =
        values === undefined ? [] : [...values];
    }
    const names = new Set<string>([
      ...(entries[MP4_ITEM_NAMES_KEY] ?? []),
      ...(plan?.effects.names ?? []),
    ]);
    if (names.size > 0) fields[MP4_ITEM_NAMES_KEY] = [...names];
    host.applyMP4PropertyFields(fields);
    for (const edit of plan?.effects.edits.values() ?? []) {
      assertAtomEdit(
        host.applyMP4AtomEdit(edit.key, edit.type, edit.values),
        edit.key,
      );
    }
  };

  const writeProperty = (key: string, value: string): void => {
    const wireKey = toTagLibKey(fromTagLibKey(key));
    const entries: Record<string, string[]> = {
      [wireKey]: value === "" ? [] : [value],
    };
    // A total-only write must carry the numerator it pairs with: without it
    // the int-pair fold has nothing to keep and writes "0/total" (the
    // setProperties facade does the same before calling the handle).
    const rawKey = PAIR_RAW_KEY[wireKey];
    if (rawKey !== undefined && value !== "") {
      const numerator = (host.getProperties()[rawKey]?.[0] ?? "").split("/")[0];
      if (numerator !== "") entries[rawKey] = [numerator];
    }
    if (host.isMP4()) {
      applyMp4Write(entries, "propertyMap");
      return;
    }
    recordWrite(entries, "propertyMap");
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
    const kind: PropertyWriteKind =
      keys.length === 1 && keys[0] === "comment" ? "comment" : "typedSetter";
    if (host.isMP4()) {
      applyMp4Write(entries, kind);
      return;
    }
    recordWrite(entries, kind);
    host.writeTyped(data);
  };

  const setProperties = (update: Record<string, string[]>): void => {
    if (Object.keys(update).length === 0) return; // A merge of nothing.
    if (host.isMP4()) {
      applyMp4Write(update, "propertyMap");
      return;
    }
    recordWrite(update, "propertyMap");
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
    recordWrite({ LYRICS: texts }, "propertyMap");
    mergeProperties(host, { LYRICS: texts });
  };

  return {
    recordWrite,
    applyMp4Write,
    writeProperty,
    setTagData,
    setProperties,
    setLyrics,
  };
}
