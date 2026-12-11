/**
 * The WASI MP4 state as if every pending atom edit were applied (ADR-010
 * decisions 5/8): the effective freeform list and the rating mirror.
 *
 * The log stores one edit per atom, last write wins. The freeform view is the
 * snapshot's typed list overlaid with those edits, minus the text atoms a
 * pending property write deletes (they are log removals), plus the staged
 * RATING atom while the ratings channel is the dirty one. Typed atoms are
 * always part of the list. The rating channel and the atom stay in step in
 * both directions: a rating write mirrors RATING with C++'s `%.6g` format, and
 * a list/item write to RATING updates `ratings`.
 */

import type { RawMP4FreeformItem } from "../../types/tags.ts";
import {
  MP4_FREEFORM_PREFIX,
  splitFreeformAtom,
} from "../../taglib/mp4-atom-fields.ts";
import {
  withAtomEdit,
  type AtomEdit,
  type AtomEditLog,
} from "../../taglib/mp4-atom-edits.ts";
import { isMP4 } from "./audio-properties.ts";
import {
  getRatings as channelRatings,
  setRatings as stageRatings,
} from "./structured-fields.ts";

export const RATING_ATOM = `${MP4_FREEFORM_PREFIX}RATING`;
export const ADVISORY_ATOM = `${MP4_FREEFORM_PREFIX}ITUNESADVISORY`;

/** What the rating/freeform helpers need from the handle state. */
export interface AtomEditState {
  tagData: Record<string, unknown> | null;
  fileData: Uint8Array | null;
  atomEdits: AtomEditLog;
  /** The value each property write carried (null = cleared), by field. */
  writtenFields: Map<string, readonly string[] | null>;
  /** Fields whose last write was a typed `tag()` setter or the comment. */
  typedFields: Set<string>;
  dirty: Set<string>;
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

export function decodeText(value: Uint8Array): string {
  return decoder.decode(value);
}

export function encodeText(value: string): Uint8Array {
  return encoder.encode(value);
}

/**
 * C's `%.6g` (the MP4 RATING writer's format), for the JS-side mirror:
 * six significant digits, trailing zeros stripped, an exponent outside
 * `[-4, 6)` with a signed two-digit exponent (`1e-07`, `0.333333`, `0.8`).
 */
export function formatRating(value: number): string {
  if (!Number.isFinite(value)) return value > 0 ? "1" : "0";
  if (value === 0) return "0";
  const exponent = Math.floor(Math.log10(Math.abs(value)));
  if (exponent < -4 || exponent >= 6) {
    const [mantissa = "", rawExponent = "+0"] = value
      .toExponential(5)
      .split("e");
    const trimmed = mantissa.replace(/0+$/, "").replace(/\.$/, "");
    const digits = rawExponent.slice(1).padStart(2, "0");
    return `${trimmed}e${rawExponent[0]}${digits}`;
  }
  const decimals = Math.max(0, 6 - 1 - exponent);
  const fixed = value.toFixed(decimals);
  return fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
}

/** The raw snapshot's typed freeform list (`_mp4Freeform`). */
export function rawFreeformItems(
  tagData: Record<string, unknown> | null,
): RawMP4FreeformItem[] {
  const items = tagData?._mp4Freeform;
  return Array.isArray(items) ? (items as RawMP4FreeformItem[]) : [];
}

function sameMeanName(
  item: RawMP4FreeformItem,
  mean: string,
  name: string,
): boolean {
  return item.mean === mean && item.name === name;
}

/** The effective freeform list: snapshot + pending edits + staged RATING. */
export function effectiveFreeform(state: AtomEditState): RawMP4FreeformItem[] {
  const items = [...rawFreeformItems(state.tagData)];
  for (const [atom, edit] of state.atomEdits) {
    if (!atom.startsWith("----:")) continue;
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) continue;
    const kept = items.filter(
      (item) => !sameMeanName(item, parts.mean, parts.name),
    );
    items.length = 0;
    items.push(...kept);
    for (const value of edit.values) {
      items.push({
        mean: parts.mean,
        name: parts.name,
        type: edit.type,
        value,
      });
    }
  }
  // The RATING atom has no property slot: while the ratings channel is the
  // dirty one, the structured write is authoritative and the atom mirrors it.
  if (!state.atomEdits.has(RATING_ATOM) && state.dirty.has("ratings")) {
    const kept = items.filter(
      (item) => !sameMeanName(item, "com.apple.iTunes", "RATING"),
    );
    items.length = 0;
    items.push(...kept);
    const rating = channelRatings(state.tagData)[0]?.rating;
    if (rating !== undefined && Number.isFinite(rating)) {
      items.push({
        mean: "com.apple.iTunes",
        name: "RATING",
        type: 1,
        value: encodeText(formatRating(rating)),
      });
    }
  }
  return items;
}

/** The rating a list/item RATING write stages; [] when it removes the atom. */
export function syncRatingsFromAtom(
  state: AtomEditState,
  items: readonly RawMP4FreeformItem[],
): void {
  const first = items[0];
  const rating =
    first !== undefined && first.type === 1
      ? Number(decodeText(first.value))
      : Number.NaN;
  const next = Number.isFinite(rating)
    ? [{ rating, email: "", counter: 0 }]
    : [];
  state.tagData = { ...state.tagData, ratings: next };
}

/** The rating surface: a pending RATING edit wins over the channel. */
export function getRatings(
  state: AtomEditState,
): { rating: number; email: string; counter: number }[] {
  const edit = state.atomEdits.get(RATING_ATOM);
  if (edit !== undefined) {
    const value =
      edit.values.length > 0 && edit.type === 1
        ? Number(decodeText(edit.values[0]))
        : Number.NaN;
    return Number.isFinite(value)
      ? [{ rating: value, email: "", counter: 0 }]
      : [];
  }
  return channelRatings(state.tagData);
}

/**
 * A rating write mirrors the RATING atom (ADR-010 decision 5): it supersedes a
 * pending item/list edit and, on MP4, stores the `%.6g` value the atom will
 * hold so the two views agree before the save.
 */
export function setRatings(
  state: AtomEditState,
  ratings: { rating: number; email?: string; counter?: number }[],
): void {
  const next = new Map(state.atomEdits);
  next.delete(RATING_ATOM);
  state.atomEdits = next;
  const rounded = ratings.map((entry) =>
    isMP4(state.tagData, state.fileData) && Number.isFinite(entry.rating)
      ? { ...entry, rating: Number(formatRating(entry.rating)) }
      : entry,
  );
  state.tagData = stageRatings(state.tagData, rounded);
}

/**
 * Drop `_mp4ItemNames` entries for atoms that are no longer live (G1): the C++
 * name restore must only honour a name while its atom exists, or a later
 * canonical write keeps the old spelling. Called after every item/list/property
 * write.
 */
export function pruneItemNames(state: AtomEditState): void {
  const names = state.tagData?._mp4ItemNames;
  if (!Array.isArray(names)) return;
  const live = new Set(
    effectiveFreeform(state).map((item) => `----:${item.mean}:${item.name}`),
  );
  const kept = (names as string[]).filter((name) => live.has(name));
  const tagData = { ...state.tagData };
  if (kept.length > 0) tagData._mp4ItemNames = kept;
  else delete tagData._mp4ItemNames;
  state.tagData = tagData;
}

/** Deep-copy the raw list for an accessor (bytes included). */
export function cloneFreeformItems(
  items: readonly RawMP4FreeformItem[],
): RawMP4FreeformItem[] {
  return items.map((item) => ({ ...item, value: new Uint8Array(item.value) }));
}

/** Replace one atom in the log (`values` empty removes it). */
export function setAtomEdit(
  log: AtomEditLog,
  key: string,
  type: number,
  values: readonly Uint8Array[],
): Map<string, AtomEdit> {
  return new Map(withAtomEdit(log, { key, type, values }));
}
