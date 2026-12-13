/**
 * @fileoverview The per-owner metadata structure and its one diff.
 *
 * `tagData._tags` holds each physical tag's own values; `tagData._tagsBase`
 * is the snapshot as loaded. Edits mutate `_tags` (and the structured
 * channels); a save diffs the two and emits only the changed values for the
 * owners that changed. `refreshDerived` projects the Model A read surface
 * (primary properties, per-tag scalar projection, numeric scalars) from the
 * structure — the projection is derived, never authoritative.
 */

import {
  fromTagLibKey,
  mp4FreeformAtomNames,
  remapKeysFromTagLib,
  toTagLibKey,
} from "../constants/properties.ts";
import {
  INTERNAL_KEYS,
  AUDIO_KEYS,
  type RawMP4ItemEntry,
} from "../runtime/wasi-adapter/tag-keys.ts";
import { MetadataError } from "../errors.ts";
import { parseLeadingInt } from "../utils/mirror-fields.ts";
import type { RawMP4FreeformItem } from "../types/tags.ts";
import {
  asciiUpper,
  atomDerivedField,
  atomFields,
  atomPropertyKey,
  atomsForField,
  freeformAtomForProperty,
  MP4_ADVISORY_ATOM,
  MP4_ADVISORY_FIELD,
  MP4_ATOM_PROPERTY,
  MP4_FREEFORM_PREFIX,
  MP4_RATING_ATOM,
  renderAtomText,
  splitFreeformAtom,
  writtenKeyForTypedAtom,
} from "./mp4-atom-fields.ts";

export interface OwnerDescriptor {
  name: string;
  kind: string;
  property: boolean;
  primary: boolean;
}

export interface OwnerDeltaEntry {
  key: string;
  values: string[];
}

export interface OwnerDelta {
  owner: string;
  entries: OwnerDeltaEntry[];
}

type Tags = Record<string, Record<string, string[]>>;

const TAGS_KEY = "_tags";
const BASE_KEY = "_tagsBase";
const OWNERS_KEY = "_ownerInfo";
const VIEW_KEY = "_viewKeys";

function cloneTags(tags: Tags): Tags {
  const out: Tags = {};
  for (const [owner, values] of Object.entries(tags)) {
    const copy: Record<string, string[]> = {};
    for (const [key, list] of Object.entries(values)) copy[key] = [...list];
    out[owner] = copy;
  }
  return out;
}

function normalizeOwnerValues(
  raw: Record<string, unknown> | undefined,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (raw === undefined || raw === null) return out;
  for (const [key, value] of Object.entries(raw)) {
    const list = Array.isArray(value) ? value.map(String) : [String(value)];
    if (list.length > 0) out[key] = list;
  }
  return out;
}

/** Attach the per-owner structure and its baseline to a decoded snapshot. */
export function attachStructure(
  tagData: Record<string, unknown>,
): Record<string, unknown> {
  if (tagData[BASE_KEY] !== undefined) return tagData;
  const ownersRaw = tagData[OWNERS_KEY];
  const owners: OwnerDescriptor[] = Array.isArray(ownersRaw)
    ? ownersRaw.map((entry) => {
        const value = entry as Record<string, unknown>;
        return {
          name: typeof value.name === "string" ? value.name : "Primary",
          kind: typeof value.kind === "string" ? value.kind : "Primary",
          property: value.property === true || value.kind === "Primary",
          primary: value.primary === true,
        };
      })
    : [];
  const tagsRaw = (tagData[TAGS_KEY] ?? {}) as Record<string, unknown>;
  const tags: Tags = {};
  for (const owner of owners) {
    const raw = tagsRaw[owner.name] as Record<string, unknown> | undefined;
    if (raw !== undefined) tags[owner.name] = normalizeOwnerValues(raw);
  }
  // A read snapshot without per-owner info (a test double or an old binary):
  // one primary owner from the top-level map.
  if (owners.length === 0) {
    const values: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(tagData)) {
      if (INTERNAL_KEYS.has(key) || AUDIO_KEYS.has(key)) continue;
      if (key.startsWith("_")) continue;
      const list = Array.isArray(value)
        ? value.map(String)
        : typeof value === "string" || typeof value === "number"
          ? [String(value)]
          : undefined;
      if (list !== undefined && list.length > 0)
        values[toTagLibKey(key)] = list;
    }
    tags.Primary = values;
    owners.push({
      name: "Primary",
      kind: "Primary",
      property: true,
      primary: true,
    });
  }
  // The top-level property surface is DERIVED from `_tags`; the native read's
  // flat map (and its `track`/`year` mirrors) must not survive beside it or a
  // clear leaves a stale mirror behind. Audio metrics, internal channels and
  // `_`-prefixed state are kept.
  const next: Record<string, unknown> = { ...tagData };
  for (const key of Object.keys(next)) {
    if (INTERNAL_KEYS.has(key) || AUDIO_KEYS.has(key)) continue;
    if (key.startsWith("_")) continue;
    delete next[key];
  }
  Object.assign(next, {
    [OWNERS_KEY]: owners,
    [TAGS_KEY]: tags,
    [BASE_KEY]: cloneTags(tags),
    _mp4BaselineJson: JSON.stringify({
      items: tagData._mp4Items ?? {},
      freeform: tagData._mp4Freeform ?? [],
    }),
  });
  return refreshDerived(next);
}

export function structureOwners(
  tagData: Record<string, unknown>,
): OwnerDescriptor[] {
  const owners = tagData[OWNERS_KEY];
  return Array.isArray(owners) ? (owners as OwnerDescriptor[]) : [];
}

export function structureTags(tagData: Record<string, unknown>): Tags {
  return (tagData[TAGS_KEY] ?? {}) as Tags;
}

export function pairKindOf(
  tagData: Record<string, unknown>,
): "mp4" | "folding" | "separate" {
  const value = tagData._pairValidation;
  return value === "mp4" || value === "folding" ? value : "separate";
}

/** The format's primary owner name. */
export function primaryOwner(tagData: Record<string, unknown>): string {
  const owners = structureOwners(tagData);
  return (
    owners.find((owner) => owner.primary)?.name ?? owners[0]?.name ?? "Primary"
  );
}

function isPairKey(key: string): boolean {
  const wire = key.toUpperCase();
  return (
    wire === "TRACKNUMBER" ||
    wire === "TRACKTOTAL" ||
    wire === "TOTALTRACKS" ||
    wire === "DISCNUMBER" ||
    wire === "DISCTOTAL" ||
    wire === "TOTALDISCS" ||
    wire === "TRACKNUM" ||
    wire === "TRACK"
  );
}

/** A property write's effect on one field: its values, or a clear. */
export type PropertyWriteKind = "propertyMap" | "typedSetter" | "comment";

interface FreeformAtomGroup {
  atom: string;
  mean: string;
  name: string;
  type: number;
  texts: string[];
}

function freeformAtomKey(entry: RawMP4FreeformItem): string {
  return `----:${entry.mean}:${entry.name}`;
}

function groupFreeform(
  entries: readonly RawMP4FreeformItem[],
): Map<string, RawMP4FreeformItem[]> {
  const groups = new Map<string, RawMP4FreeformItem[]>();
  for (const entry of entries) {
    const key = freeformAtomKey(entry);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [entry]);
    else group.push(entry);
  }
  return groups;
}

function freeformAtomGroups(
  entries: readonly RawMP4FreeformItem[],
): Map<string, FreeformAtomGroup> {
  const groups = new Map<string, FreeformAtomGroup>();
  for (const [atom, items] of groupFreeform(entries)) {
    const first = items[0];
    if (first === undefined) continue;
    groups.set(atom, {
      atom,
      mean: first.mean,
      name: first.name,
      type: first.type,
      texts:
        first.type === 1
          ? items.map((item) => textDecoder.decode(item.value))
          : [],
    });
  }
  return groups;
}

function sameFreeformEntries(
  a: readonly RawMP4FreeformItem[],
  b: readonly RawMP4FreeformItem[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    if (other === undefined || item.type !== other.type) return false;
    const left = bytesOf(item.value);
    const right = bytesOf(other.value);
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return false;
    }
    return true;
  });
}

function mp4Baseline(tagData: Record<string, unknown>): {
  items: Record<string, RawMP4ItemEntry>;
  freeform: RawMP4FreeformItem[];
} {
  const raw = tagData._mp4BaselineJson;
  if (typeof raw !== "string") return { items: {}, freeform: [] };
  try {
    return JSON.parse(raw) as {
      items: Record<string, RawMP4ItemEntry>;
      freeform: RawMP4FreeformItem[];
    };
  } catch {
    return { items: {}, freeform: [] };
  }
}

/** The exact atoms whose value differs from the loaded baseline. */
export function mp4ChangedAtoms(tagData: Record<string, unknown>): Set<string> {
  const changed = new Set<string>();
  if (pairKindOf(tagData) !== "mp4") return changed;
  const base = mp4Baseline(tagData);
  const items = (tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>;
  for (const key of new Set([
    ...Object.keys(base.items),
    ...Object.keys(items),
  ])) {
    if (base.items[key]?.value !== items[key]?.value) changed.add(key);
  }
  const before = groupFreeform(base.freeform);
  const after = groupFreeform(
    (tagData._mp4Freeform ?? []) as RawMP4FreeformItem[],
  );
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (!sameFreeformEntries(before.get(key) ?? [], after.get(key) ?? [])) {
      changed.add(key);
    }
  }
  return changed;
}

function setOwnerValue(
  tags: Tags,
  owner: string,
  key: string,
  values: readonly string[] | null,
): void {
  const ownerValues = tags[owner] ?? {};
  // The write is authoritative for its field: every non-canonical spelling of
  // the same read identity (ALBUM ARTIST, ORGANIZATION, MUSICBRAINZ_ALBUMTYPE,
  // TOTALTRACKS, case variants) is superseded, never left beside the value.
  const identity = fromTagLibKey(key);
  for (const existing of Object.keys(ownerValues)) {
    if (existing === key) continue;
    if (fromTagLibKey(existing) === identity) delete ownerValues[existing];
  }
  if (values === null || values.length === 0) delete ownerValues[key];
  else ownerValues[key] = [...values];
  tags[owner] = ownerValues;
}

/** All owner names in structure order. */
function ownerNames(tagData: Record<string, unknown>): string[] {
  return structureOwners(tagData).map((owner) => owner.name);
}

function propertyOwnerNames(tagData: Record<string, unknown>): string[] {
  return structureOwners(tagData)
    .filter((owner) => owner.property)
    .map((owner) => owner.name);
}

/** A broadcast (`tag()` setter) reaches every tag in the structure. */
export function writeScalar(
  tagData: Record<string, unknown>,
  owner: string | null,
  key: string,
  values: readonly string[] | null,
  kind: PropertyWriteKind = "typedSetter",
): Record<string, unknown> {
  tagData = applyMp4PropertyWrite(tagData, key, values, kind);
  const tags = structureTags(tagData);
  for (const target of owner === null ? ownerNames(tagData) : [owner]) {
    setOwnerValue(tags, target, key, values);
  }
  return refreshDerived({ ...tagData, [TAGS_KEY]: tags });
}

/** A property-map write (File::setProperties) reaches the format subset. */
export function writeToOwners(
  tagData: Record<string, unknown>,
  targets: readonly string[],
  key: string,
  values: readonly string[] | null,
  kind: PropertyWriteKind = "propertyMap",
): Record<string, unknown> {
  tagData = applyMp4PropertyWrite(tagData, key, values, kind);
  const tags = structureTags(tagData);
  for (const owner of targets) setOwnerValue(tags, owner, key, values);
  return refreshDerived({ ...tagData, [TAGS_KEY]: tags });
}

export function propertyTargets(tagData: Record<string, unknown>): string[] {
  return propertyOwnerNames(tagData);
}

/** Remove every key of one component on an owner. */
function clearOwnerKeys(
  tags: Tags,
  owner: string,
  keys: readonly string[],
): void {
  const values = tags[owner];
  if (values === undefined) return;
  for (const key of keys) delete values[key];
}

function ownerValues(
  tags: Tags,
  owner: string,
  key: string,
): string[] | undefined {
  return tags[owner]?.[key];
}

/** Folding-owner suffix agreement: one distinct suffix or a conflict. */
function agreedSuffix(values: readonly string[]): string | undefined {
  let agreed: string | undefined;
  for (const value of values) {
    const slash = value.indexOf("/");
    if (slash === -1) continue;
    const suffix = value.slice(slash + 1);
    if (agreed === undefined) agreed = suffix;
    else if (agreed !== suffix) return "\u0000conflict";
  }
  return agreed;
}

function foldingRepresentable(value: string): boolean {
  return value.indexOf("/") === -1 || !value.startsWith("/");
}

function ambiguous(family: string): MetadataError {
  return new MetadataError(
    "write",
    `Cannot resolve the ${family} number: the file holds conflicting denominators (AMBIGUOUS_VALUE)`,
    family === "track" ? "TRACKNUMBER" : "DISCNUMBER",
    { code: "AMBIGUOUS_VALUE" },
  );
}

export interface PairEdit {
  readonly family: "track" | "disc";
  readonly scope: "typed" | "property";
  /** A raw property numerator list (verbatim) or a typed number. */
  readonly raw?: readonly string[];
  readonly number?: readonly string[];
  readonly total?: readonly string[];
  readonly numeratorClear?: boolean;
  readonly totalClear?: boolean;
  readonly familyClear?: boolean;
  /** Supplied by the same public operation (raw complete-pair precedence). */
  readonly totalSameOperation?: boolean;
  readonly rawCompletePair?: boolean;
}

const NUM = { track: "TRACKNUMBER", disc: "DISCNUMBER" } as const;
const TOTAL = { track: "TRACKTOTAL", disc: "DISCTOTAL" } as const;
const TOTALS = {
  track: ["TRACKTOTAL", "TOTALTRACKS"],
  disc: ["DISCTOTAL", "TOTALDISCS"],
} as const;
const ALIASES = {
  track: ["TRACKNUM", "TRACK"],
  disc: [],
} as const;
const ATOM = { track: "trkn", disc: "disk" } as const;

/** A denominator this handle staged — not one the loaded file stated. */
function stagedSuffix(
  tagData: Record<string, unknown>,
  owner: string,
  family: "track" | "disc",
  current: readonly string[],
): string | undefined {
  const now = agreedSuffix(current);
  if (now === undefined || now === "\u0000conflict") return undefined;
  const base =
    ((tagData[BASE_KEY] as Tags | undefined)?.[owner] ?? {})[NUM[family]] ?? [];
  return agreedSuffix(base) === now ? undefined : now;
}

/** A staged separate total field, if this handle wrote one. */
function stagedTotal(
  tagData: Record<string, unknown>,
  tags: Tags,
  owner: string,
  family: "track" | "disc",
): string | undefined {
  const keys = TOTALS[family];
  const now = keys.flatMap((key) => ownerValues(tags, owner, key) ?? []);
  if (now.length === 0) return undefined;
  const base = (tagData[BASE_KEY] as Tags | undefined)?.[owner] ?? {};
  const before = keys.flatMap((key) => base[key] ?? []);
  if (now.length === before.length && now.every((v, i) => v === before[i]))
    return undefined;
  return now[0];
}

function isFolding(tagData: Record<string, unknown>, owner: OwnerDescriptor) {
  if (owner.kind !== "ID3v2") return false;
  const kind = pairKindOf(tagData);
  if (kind === "folding") {
    // WAV/AIFF keep their total in an independent TXXX field.
    const format = tagData.containerFormat;
    return format !== "WAV" && format !== "AIFF";
  }
  return false;
}

function editFoldingOwner(
  tagData: Record<string, unknown>,
  tags: Tags,
  owner: string,
  edit: PairEdit,
): void {
  const family = edit.family;
  const numKey = NUM[family];
  const existing = ownerValues(tags, owner, numKey) ?? [];
  const totalKeys = [...TOTALS[family]];
  const totals = totalKeys.flatMap(
    (key) => ownerValues(tags, owner, key) ?? [],
  );
  const rawValues = edit.raw;
  const typed = edit.number;
  // A literal [""] total is an EXCLUDED component, not a clear. A folded pair
  // cannot express it, so a numerator supplied with it is dropped whole.
  const totalExcluded = edit.total?.length === 1 && edit.total[0] === "";
  if (edit.familyClear) {
    clearOwnerKeys(tags, owner, [numKey, ...totalKeys, ...ALIASES[family]]);
    return;
  }
  if (totalExcluded && (rawValues !== undefined || typed !== undefined)) return;
  if (edit.numeratorClear) {
    clearOwnerKeys(tags, owner, [numKey, ...totalKeys, ...ALIASES[family]]);
    if (
      edit.total !== undefined &&
      edit.total.length > 0 &&
      edit.total[0] !== ""
    ) {
      setOwnerValue(tags, owner, numKey, [`0/${edit.total[0]}`]);
    }
    return;
  }
  if (rawValues !== undefined) {
    const values = [...rawValues];
    if (values.length === 0) {
      clearOwnerKeys(tags, owner, [numKey, ...totalKeys, ...ALIASES[family]]);
      return;
    }
    if (values.length === 1 && values[0].includes("/")) {
      // A raw complete pair wins unless a STRICTLY LATER total supersedes it.
      if (
        !edit.totalSameOperation &&
        edit.total !== undefined &&
        edit.total.length === 1
      ) {
        setOwnerValue(tags, owner, numKey, [
          `${values[0].split("/")[0]}/${edit.total[0]}`,
        ]);
      } else if (!edit.totalSameOperation && edit.totalClear === true) {
        setOwnerValue(tags, owner, numKey, [values[0].split("/")[0]]);
      } else {
        setOwnerValue(tags, owner, numKey, values);
      }
      clearOwnerKeys(tags, owner, totalKeys);
      return;
    }
    if (values.length > 1) {
      setOwnerValue(tags, owner, numKey, values);
      clearOwnerKeys(tags, owner, totalKeys);
      return;
    }
    // A bare raw numerator replaces the file's stated pair; a denominator
    // this handle staged above is its sibling and joins it.
    const inherited = stagedSuffix(tagData, owner, family, existing);
    const joined =
      inherited === undefined ? values[0] : `${values[0]}/${inherited}`;
    setOwnerValue(tags, owner, numKey, [joined]);
    clearOwnerKeys(tags, owner, totalKeys);
    return;
  }
  if (typed !== undefined) {
    const suffix = agreedSuffix([...existing, ...totals]);
    if (suffix === "\u0000conflict") throw ambiguous(family);
    if (edit.total !== undefined && edit.total.length > 0) {
      if (edit.total.length > 1) throw ambiguous(family);
      setOwnerValue(tags, owner, numKey, [`${typed[0]}/${edit.total[0]}`]);
    } else if (edit.totalClear === true) {
      setOwnerValue(tags, owner, numKey, [...typed]);
    } else if (suffix !== undefined) {
      const joined = typed.map((value) =>
        value.includes("/") ? value : `${value}/${suffix}`,
      );
      setOwnerValue(
        tags,
        owner,
        numKey,
        joined.every(foldingRepresentable) ? joined : [...typed],
      );
    } else {
      setOwnerValue(tags, owner, numKey, [...typed]);
    }
    clearOwnerKeys(tags, owner, totalKeys);
    return;
  }
  // Total-only operation.
  if (totalExcluded) return;
  if (edit.totalClear === true) {
    const suffix = agreedSuffix(existing);
    if (suffix === "\u0000conflict") throw ambiguous(family);
    clearOwnerKeys(tags, owner, totalKeys);
    if (suffix !== undefined) {
      const numerators = existing.map((value) => value.split("/")[0]);
      if (numerators.every((value) => value !== "")) {
        setOwnerValue(tags, owner, numKey, numerators);
      }
    }
    return;
  }
  if (edit.total !== undefined && edit.total.length > 0) {
    if (edit.total.length > 1) throw ambiguous(family);
    const suffix = agreedSuffix(existing);
    if (suffix === "\u0000conflict") throw ambiguous(family);
    const numerator =
      existing.length > 0 ? existing[0].split("/")[0] : undefined;
    setOwnerValue(tags, owner, numKey, [
      `${numerator === undefined || numerator === "" ? "0" : numerator}/${edit.total[0]}`,
    ]);
    clearOwnerKeys(tags, owner, totalKeys);
  }
}

function editSeparateOwner(
  tagData: Record<string, unknown>,
  tags: Tags,
  owner: OwnerDescriptor,
  edit: PairEdit,
): void {
  const family = edit.family;
  const numKey = NUM[family];
  const totals = [...TOTALS[family]];
  const totalExcluded = edit.total?.length === 1 && edit.total[0] === "";
  if (edit.familyClear) {
    clearOwnerKeys(tags, owner.name, [numKey, ...totals, ...ALIASES[family]]);
    return;
  }
  if (edit.numeratorClear) {
    clearOwnerKeys(tags, owner.name, [numKey, ...ALIASES[family]]);
    if (!totalExcluded && edit.total !== undefined && edit.total.length > 0) {
      setOwnerValue(tags, owner.name, TOTAL[family], edit.total);
      clearOwnerKeys(tags, owner.name, TOTALS[family].slice(1));
      return;
    }
    clearOwnerKeys(tags, owner.name, totals);
    return;
  }
  const supplied = edit.raw ?? edit.number;
  if (supplied !== undefined) {
    if (supplied.length === 0) {
      clearOwnerKeys(tags, owner.name, [numKey, ...totals, ...ALIASES[family]]);
      return;
    }
    if (owner.name === "ID3v1") {
      const value = supplied.length === 1 ? supplied[0] : "";
      if (/^[0-9]+$/.test(value) && Number.parseInt(value, 10) <= 255) {
        setOwnerValue(tags, owner.name, numKey, [value]);
      }
      return;
    }
    if (owner.name === "INFO") {
      if (supplied.length === 1 && supplied[0] !== "") {
        setOwnerValue(tags, owner.name, numKey, [supplied[0]]);
      }
      return;
    }
    setOwnerValue(tags, owner.name, numKey, supplied);
    clearOwnerKeys(tags, owner.name, ALIASES[family]);
    if (edit.raw !== undefined) {
      // A complete raw pair needs no sibling; a bare one joins only a total
      // this handle staged. An explicit total from the same operation is an
      // independent field on a separate-field owner and survives beside it.
      if (supplied.length === 1 && !supplied[0].includes("/")) {
        const staged = stagedTotal(tagData, tags, owner.name, family);
        if (staged !== undefined) {
          setOwnerValue(tags, owner.name, numKey, [`${supplied[0]}/${staged}`]);
        }
      }
      if (!totalExcluded && edit.total !== undefined && edit.total.length > 0) {
        setOwnerValue(tags, owner.name, TOTAL[family], edit.total);
        clearOwnerKeys(tags, owner.name, TOTALS[family].slice(1));
      } else if (edit.totalClear === true || edit.total === undefined) {
        clearOwnerKeys(tags, owner.name, totals);
      }
      return;
    }
    // A typed numerator leaves the owner's own total as its sibling; an
    // explicit total from the same operation replaces it.
    if (edit.totalClear === true) clearOwnerKeys(tags, owner.name, totals);
    else if (
      !totalExcluded &&
      edit.total !== undefined &&
      edit.total.length > 0
    ) {
      setOwnerValue(tags, owner.name, TOTAL[family], edit.total);
      clearOwnerKeys(tags, owner.name, TOTALS[family].slice(1));
    }
    return;
  }
  if (totalExcluded) return;
  if (edit.totalClear === true) {
    clearOwnerKeys(tags, owner.name, totals);
    return;
  }
  if (edit.total !== undefined && edit.total.length > 0) {
    if (owner.name === "ID3v1" || owner.name === "INFO") return;
    setOwnerValue(tags, owner.name, TOTAL[family], edit.total);
    clearOwnerKeys(tags, owner.name, TOTALS[family].slice(1));
  }
}

/** One MP4 item value as TagLib renders it: a zero total is omitted. */
function renderPair(number: string, total: string): string {
  const parsedNumber = Number.parseInt(number, 10);
  const parsedTotal = Number.parseInt(total, 10);
  const normalized = Number.isNaN(parsedNumber) ? "0" : String(parsedNumber);
  return Number.isNaN(parsedTotal) || parsedTotal === 0
    ? normalized
    : `${normalized}/${parsedTotal}`;
}

function splitPair(value: string): { number: string; total: string } {
  const slash = value.indexOf("/");
  return slash === -1
    ? { number: value, total: "0" }
    : { number: value.slice(0, slash), total: value.slice(slash + 1) };
}

function applyMp4Edit(
  tagData: Record<string, unknown>,
  edit: PairEdit,
): Record<string, unknown> {
  const family = edit.family;
  const atom = ATOM[family];
  const items = {
    ...((tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>),
  };
  const current = splitPair(items[atom]?.value ?? "");
  /**
   * A property total write stages the effective pair in `_tags` (the fact a
   * later bare numerator inherits); the pair itself rides the exact atom edit,
   * so the owner delta never carries these keys (the save payload drops them).
   */
  const stagePair = (
    next: Record<string, unknown>,
    value: string | null,
  ): Record<string, unknown> => {
    const key = NUM[family];
    const primary = primaryOwner(next);
    const tags = structureTags(next);
    const values = { ...tags[primary] };
    if (value === null) {
      if (!(key in values)) return next;
      delete values[key];
    } else {
      values[key] = [value];
    }
    return { ...next, [TAGS_KEY]: { ...tags, [primary]: values } };
  };
  const validateInt = (value: string): void => {
    if (!/^[0-9]+$/.test(value) || Number.parseInt(value, 10) > 32767) {
      throw new MetadataError(
        "write",
        `Invalid MP4 ${family} value "${value}": expected 0..32767 (INVALID_INPUT)`,
        undefined,
        { code: "INVALID_INPUT" },
      );
    }
  };
  const write = (
    value: string,
    staged?: string | null,
  ): Record<string, unknown> => {
    const slash = value.indexOf("/");
    const rendered =
      slash === -1
        ? renderPair(value, "0")
        : renderPair(value.slice(0, slash), value.slice(slash + 1));
    items[atom] = {
      value: rendered,
      ...(items[atom]?.property !== undefined
        ? { property: items[atom].property }
        : {}),
    };
    const next = refreshDerived({ ...tagData, _mp4Items: items });
    return staged === undefined ? next : stagePair(next, staged);
  };
  const remove = (): Record<string, unknown> => {
    delete items[atom];
    return refreshDerived({ ...tagData, _mp4Items: items });
  };
  const ambiguous = (): MetadataError =>
    new MetadataError("write", `Ambiguous ${family} value`, undefined, {
      code: "AMBIGUOUS_VALUE",
    });
  // A literal [""] total is an excluded component; an MP4 atom pair has no
  // representation for it, so the write is rejected rather than guessed.
  if (edit.total?.length === 1 && edit.total[0] === "") {
    throw new MetadataError(
      "write",
      `Invalid MP4 ${family} total "" (INVALID_INPUT)`,
      undefined,
      { code: "INVALID_INPUT" },
    );
  }
  if (edit.familyClear || edit.numeratorClear) {
    if (edit.total !== undefined && edit.total.length === 1) {
      validateInt(edit.total[0]);
      return write(`0/${edit.total[0]}`, `0/${edit.total[0]}`);
    }
    return stagePair(remove(), null);
  }
  if (edit.raw !== undefined) {
    if (edit.raw.length !== 1) throw ambiguous();
    const value = edit.raw[0];
    const parts = value.split("/");
    if (parts.length > 2) {
      throw new MetadataError(
        "write",
        `Invalid MP4 ${family} value "${value}" (INVALID_INPUT)`,
        undefined,
        { code: "INVALID_INPUT" },
      );
    }
    for (const part of parts) validateInt(part);
    // A complete raw pair is the whole pair.
    if (parts.length === 2) {
      return write(renderPair(parts[0], parts[1]));
    }
    const number = parts[0];
    // A total from the same operation joins the bare numerator.
    if (edit.total !== undefined && edit.total.length === 1) {
      validateInt(edit.total[0]);
      const value = renderPair(number, edit.total[0]);
      return write(value, value);
    }
    // A bare raw numerator replaces the pair; it inherits only a total this
    // handle staged through a property total write.
    const staged = stagedSuffix(tagData, primaryOwner(tagData), family, [
      ...(structureTags(tagData)[primaryOwner(tagData)]?.[NUM[family]] ?? []),
    ]);
    return write(renderPair(number, staged ?? "0"));
  }
  if (edit.totalClear === true) {
    if (edit.number !== undefined) {
      if (edit.number.length !== 1) throw ambiguous();
      validateInt(edit.number[0]);
      return write(renderPair(edit.number[0], "0"), null);
    }
    if (current.number === "") return stagePair(remove(), null);
    validateInt(current.number);
    return write(renderPair(current.number, "0"), null);
  }
  if (edit.total !== undefined && edit.total.length === 1) {
    validateInt(edit.total[0]);
    const number =
      edit.number?.[0] ?? (current.number === "" ? "0" : current.number);
    validateInt(number);
    const value = renderPair(number, edit.total[0]);
    return write(value, value);
  }
  if (edit.number !== undefined) {
    if (edit.number.length !== 1) throw ambiguous();
    validateInt(edit.number[0]);
    return write(renderPair(edit.number[0], current.total));
  }
  return tagData;
}

/**
 * Apply one pair edit. A typed operation broadcasts to every owner; a
 * property-map operation reaches the format's property owners only.
 */
export function editPair(
  tagData: Record<string, unknown>,
  edit: PairEdit,
): Record<string, unknown> {
  if (pairKindOf(tagData) === "mp4") return applyMp4Edit(tagData, edit);
  const tags = structureTags(tagData);
  const owners = structureOwners(tagData);
  const targets =
    edit.scope === "typed" ? owners : owners.filter((owner) => owner.property);
  for (const owner of targets) {
    if (isFolding(tagData, owner))
      editFoldingOwner(tagData, tags, owner.name, edit);
    else editSeparateOwner(tagData, tags, owner, edit);
  }
  return refreshDerived({ ...tagData, [TAGS_KEY]: tags });
}

/** Replace the structured channel payloads the caller changed. */
export function setChannels(
  tagData: Record<string, unknown>,
  keys: Record<string, unknown>,
): Record<string, unknown> {
  return { ...tagData, ...keys };
}

/** One key's changed values per owner, in owner/sorted-key order. */
export function structureDiff(tagData: Record<string, unknown>): OwnerDelta[] {
  const current = structureTags(tagData);
  const base = (tagData[BASE_KEY] ?? {}) as Tags;
  const out: OwnerDelta[] = [];
  for (const owner of structureOwners(tagData)) {
    const now = current[owner.name] ?? {};
    const before = base[owner.name] ?? {};
    const keys = new Set([...Object.keys(now), ...Object.keys(before)]);
    const entries: OwnerDeltaEntry[] = [];
    for (const key of [...keys].sort()) {
      const a = now[key] ?? [];
      const b = before[key] ?? [];
      if (
        a.length === b.length &&
        a.every((value, index) => value === b[index])
      ) {
        continue;
      }
      entries.push({ key, values: [...a] });
    }
    if (entries.length > 0) out.push({ owner: owner.name, entries });
  }
  return out;
}

/** The property key an exact atom contributes to, if any. */
function mp4ProjectionKey(atom: string): string | undefined {
  if (atom === "rtng") return "ITUNESADVISORY";
  const property = atomPropertyKey(atom);
  return property === undefined ? undefined : asciiUpper(property);
}

/** Every value the current atom structure contributes to one property key. */
function collectAtomPropertyValues(
  tagData: Record<string, unknown>,
  key: string,
): string[] {
  const contributions: { atom: string; values: string[] }[] = [];
  for (const [atom, entry] of Object.entries(
    (tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>,
  )) {
    if (mp4ProjectionKey(atom) !== key) continue;
    contributions.push({ atom, values: [entry.value] });
  }
  for (const group of freeformAtomGroups(
    (tagData._mp4Freeform ?? []) as RawMP4FreeformItem[],
  ).values()) {
    if (group.type !== 1 || mp4ProjectionKey(group.atom) !== key) continue;
    contributions.push({ atom: group.atom, values: group.texts });
  }
  contributions.sort((left, right) =>
    left.atom < right.atom ? -1 : left.atom > right.atom ? 1 : 0,
  );
  // TagLib's item map is sorted by atom name and the LAST atom of a property
  // key wins it, so two spellings never merge into one value list.
  return contributions.at(-1)?.values ?? [];
}

/**
 * `_tags` as the exact-atom structure projects it: a property an exact atom
 * edit changed (or removed) answers from the atoms, never from the stale
 * property-write snapshot beside them.
 */
export function effectiveTags(
  tagData: Record<string, unknown>,
): Record<string, Record<string, string[]>> {
  const tags = structureTags(tagData);
  if (pairKindOf(tagData) !== "mp4") return tags;
  const changed = mp4ChangedAtoms(tagData);
  if (changed.size === 0) return tags;
  const primary = primaryOwner(tagData);
  const base = tags[primary] ?? {};
  const overrides = new Map<string, string[] | undefined>();
  for (const atom of changed) {
    const key = mp4ProjectionKey(atom);
    if (key === undefined || overrides.has(key)) continue;
    const values = collectAtomPropertyValues(tagData, key);
    overrides.set(key, values.length === 0 ? undefined : values);
  }
  // TagLib's PropertyMap iterates sorted keys, and the last alias spelling
  // wins a field; the projection must preserve that order.
  const projection: Record<string, string[]> = {};
  const keys = [...new Set([...Object.keys(base), ...overrides.keys()])].sort();
  for (const key of keys) {
    if (overrides.has(key)) {
      const values = overrides.get(key);
      if (values !== undefined) projection[key] = values;
      continue;
    }
    const values = base[key];
    if (values !== undefined) projection[key] = values;
  }
  return { ...tags, [primary]: projection };
}

/** Drop a `_tags` key whose last atom contribution an exact edit removed. */
function releasePropertyKeys(
  tagData: Record<string, unknown>,
  atoms: Iterable<string>,
): Record<string, unknown> {
  const keys = new Set<string>();
  for (const atom of atoms) {
    const key = mp4ProjectionKey(atom);
    if (key === undefined) continue;
    if (collectAtomPropertyValues(tagData, key).length === 0) keys.add(key);
  }
  if (keys.size === 0) return tagData;
  const primary = primaryOwner(tagData);
  const tags = structureTags(tagData);
  const values = { ...tags[primary] };
  let changed = false;
  for (const key of keys) {
    if (!(key in values)) continue;
    delete values[key];
    changed = true;
  }
  if (!changed) return tagData;
  return { ...tagData, [TAGS_KEY]: { ...tags, [primary]: values } };
}

/** Whether any owner value differs from the baseline. */
export function structureDirty(tagData: Record<string, unknown>): boolean {
  return structureDiff(tagData).length > 0;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** A property write's non-empty values by canonical field. */
function writeValuesByField(
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): Map<string, readonly string[]> {
  const values = new Map<string, readonly string[]>();
  for (const [key, list] of Object.entries(entries)) {
    const nonEmpty = (list ?? []).filter((value) => value !== "");
    if (nonEmpty.length > 0) {
      values.set(fromTagLibKey(toTagLibKey(key)), nonEmpty);
    }
  }
  return values;
}

/** The fields a write clears: no value, or a typed setter's `[""]`. */
function writeClearedFields(
  entries: Readonly<Record<string, readonly string[] | undefined>>,
  kind: PropertyWriteKind,
): Set<string> {
  const cleared = new Set<string>();
  for (const [key, list] of Object.entries(entries)) {
    const values = list ?? [];
    if (
      values.length === 0 ||
      (kind === "typedSetter" && values.every((value) => value === ""))
    ) {
      cleared.add(fromTagLibKey(toTagLibKey(key)));
    }
  }
  return cleared;
}

/** The text freeform atom currently provisioning a field, if any. */
function liveTextGroup(
  groups: ReadonlyMap<string, FreeformAtomGroup>,
  field: string,
): string | undefined {
  for (const group of groups.values()) {
    if (group.type !== 1) continue;
    if (atomFields(group.atom, 1).includes(field)) return group.atom;
  }
  return undefined;
}

/** The atom each written freeform field must land on after the write. */
function freeformWriteTargets(
  entries: Readonly<Record<string, readonly string[] | undefined>>,
  values: ReadonlyMap<string, readonly string[]>,
  groups: ReadonlyMap<string, FreeformAtomGroup>,
): Map<string, string> {
  const targets = new Map<string, string>();
  for (const field of values.keys()) {
    if (field === MP4_ADVISORY_FIELD) continue;
    if (atomsForField(field).some((atom) => !atom.startsWith("----:"))) {
      continue;
    }
    const key = Object.keys(entries).find(
      (candidate) => fromTagLibKey(toTagLibKey(candidate)) === field,
    );
    if (key === undefined) continue;
    const canonical = freeformAtomForProperty(key);
    if (canonical === undefined || canonical === MP4_ADVISORY_ATOM) continue;
    // Reuse a live spelling only while it is the same name modulo case, and
    // never when the property supplies Apple's exact mixed-case atom name.
    const live = liveTextGroup(groups, field);
    const reuse =
      live !== undefined &&
      asciiUpper(live) === asciiUpper(canonical) &&
      mp4FreeformAtomNames([key]).length === 0;
    targets.set(field, reuse ? live : canonical);
  }
  return targets;
}

function dropFreeformAtom(
  items: RawMP4FreeformItem[],
  mean: string,
  name: string,
): void {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item !== undefined && item.mean === mean && item.name === name) {
      items.splice(i, 1);
    }
  }
}

function pushTextFreeform(
  items: RawMP4FreeformItem[],
  atom: string,
  values: readonly string[],
): void {
  const parts = splitFreeformAtom(atom);
  if (parts === undefined) return;
  for (const value of values) {
    items.push({
      mean: parts.mean,
      name: parts.name,
      type: 1,
      value: textEncoder.encode(value),
    });
  }
}

/**
 * The freeform list a property write leaves behind: text atoms of a written
 * field are replaced (or dropped when the field's atom is a standard 4CC),
 * typed atoms only by an explicit same-name write, and a cleared field's text
 * twin is deleted for every kind except a typed setter.
 */
function applyFreeformWrite(
  tagData: Record<string, unknown>,
  entries: Readonly<Record<string, readonly string[] | undefined>>,
  kind: PropertyWriteKind,
): Record<string, unknown> {
  const values = writeValuesByField(entries);
  const cleared = writeClearedFields(entries, kind);
  const items = [...((tagData._mp4Freeform ?? []) as RawMP4FreeformItem[])];
  const groups = freeformAtomGroups(items);
  const present = new Set(groups.keys());
  const targets = freeformWriteTargets(entries, values, groups);
  const advisoryWritten =
    values.has(MP4_ADVISORY_FIELD) || cleared.has(MP4_ADVISORY_FIELD);
  const drop = (atom: string): void => {
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) return;
    dropFreeformAtom(items, parts.mean, parts.name);
    present.delete(atom);
  };
  for (const group of groups.values()) {
    const atom = group.atom;
    if (!atom.startsWith(MP4_FREEFORM_PREFIX)) continue;
    if (atom === MP4_ADVISORY_ATOM) {
      if (advisoryWritten) drop(atom);
      continue;
    }
    if (group.type !== 1) {
      const key = writtenKeyForTypedAtom(atom, entries);
      if (key === undefined) continue;
      drop(atom);
      pushTextFreeform(
        items,
        atom,
        values.get(fromTagLibKey(toTagLibKey(key))) ?? [],
      );
      present.add(atom);
      continue;
    }
    const owned = atomFields(atom, 1);
    const writtenField = owned.find((field) => values.has(field));
    if (writtenField !== undefined) {
      const target = targets.get(writtenField);
      if (target === undefined || atom !== target) {
        drop(atom);
        continue;
      }
      drop(atom);
      pushTextFreeform(items, atom, values.get(writtenField) ?? []);
      present.add(atom);
      continue;
    }
    const derived = atomDerivedField(atom);
    if (
      kind !== "typedSetter" &&
      derived !== undefined &&
      cleared.has(derived)
    ) {
      drop(atom);
    }
  }
  for (const [field, list] of values) {
    const target = targets.get(field);
    if (target === undefined || present.has(target)) continue;
    pushTextFreeform(items, target, list);
    present.add(target);
  }
  return { ...tagData, _mp4Freeform: items };
}

/**
 * Keep `_mp4Items` in step with a property write: a written field's standard
 * atom gains the rendered value, a cleared field loses it, and the native
 * advisory byte mirrors an ITUNESADVISORY write.
 */
function applyStandardWrite(
  tagData: Record<string, unknown>,
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): Record<string, unknown> {
  const values = writeValuesByField(entries);
  const items = {
    ...((tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>),
  };
  let changed = false;
  for (const key of Object.keys(entries)) {
    const field = fromTagLibKey(toTagLibKey(key));
    if (field === MP4_ADVISORY_FIELD) {
      const value = values.get(field)?.[0];
      if (value === undefined) {
        if (items.rtng !== undefined) {
          delete items.rtng;
          changed = true;
        }
      } else if (items.rtng?.value !== value) {
        items.rtng = { value };
        changed = true;
      }
      continue;
    }
    for (const atom of atomsForField(field)) {
      if (atom.startsWith("----:") || atom === "rtng") continue;
      if (atom === "trkn" || atom === "disk") continue;
      const property = MP4_ATOM_PROPERTY.get(atom);
      if (property === undefined) continue;
      const list = values.get(field);
      if (list === undefined) {
        if (items[atom] !== undefined) {
          delete items[atom];
          changed = true;
        }
        continue;
      }
      const value = renderAtomText(atom, list[0] ?? "");
      const current = items[atom];
      if (current?.value === value && current.property === property) continue;
      items[atom] = { value, property };
      changed = true;
    }
  }
  return changed ? { ...tagData, _mp4Items: items } : tagData;
}

/** Apply one property write to the MP4 atom structure. */
function applyMp4PropertyWrite(
  tagData: Record<string, unknown>,
  wireKey: string,
  values: readonly string[] | null,
  kind: PropertyWriteKind,
): Record<string, unknown> {
  if (pairKindOf(tagData) !== "mp4") return tagData;
  const entries = { [wireKey]: values ?? [] };
  let next = applyFreeformWrite(tagData, entries, kind);
  next = applyStandardWrite(next, entries);
  return next;
}

/** One exact `setMP4Item` on the structure (no property-map write). */
export function setMp4ItemStructure(
  tagData: Record<string, unknown>,
  key: string,
  value: string,
): Record<string, unknown> {
  if (value === "") return removeMp4ItemStructure(tagData, key);
  const freeform = (tagData._mp4Freeform ?? []) as RawMP4FreeformItem[];
  if (key.startsWith("----:")) {
    const parts = splitFreeformAtom(key);
    // A freeform name that cannot be split still rides the exact atom edit;
    // only its typed read view is unavailable.
    if (parts === undefined) {
      const items = {
        ...((tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>),
      };
      items[key] = { value };
      return refreshDerived({ ...tagData, _mp4Items: items });
    }
    const kept = freeform.filter(
      (entry) => entry.mean !== parts.mean || entry.name !== parts.name,
    );
    kept.push({
      mean: parts.mean,
      name: parts.name,
      type: 1,
      value: textEncoder.encode(value),
    });
    return refreshDerived({ ...tagData, _mp4Freeform: kept });
  }
  const items = {
    ...((tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>),
  };
  items[key] = { value: renderAtomText(key, value) };
  const property = atomPropertyKey(key);
  if (property !== undefined) items[key].property = property;
  let next: Record<string, unknown> = { ...tagData, _mp4Items: items };
  if (key === "rtng") {
    const parts = splitFreeformAtom(MP4_ADVISORY_ATOM);
    if (parts !== undefined) {
      next = {
        ...next,
        _mp4Freeform: (
          (next._mp4Freeform ?? []) as RawMP4FreeformItem[]
        ).filter(
          (entry) => entry.mean !== parts.mean || entry.name !== parts.name,
        ),
      };
    }
  }
  return refreshDerived(next);
}

/** One exact `removeMP4Item` on the structure (no property-map write). */
export function removeMp4ItemStructure(
  tagData: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  let next = tagData;
  const removed: string[] = [];
  const dropFreeform = (atom: string): void => {
    const parts = splitFreeformAtom(atom);
    if (parts === undefined) return;
    const before = (next._mp4Freeform ?? []) as RawMP4FreeformItem[];
    const after = before.filter(
      (entry) => entry.mean !== parts.mean || entry.name !== parts.name,
    );
    if (after.length === before.length) return;
    next = { ...next, _mp4Freeform: after };
    removed.push(atom);
  };
  if (key.startsWith("----:")) {
    dropFreeform(key);
  } else {
    const items = {
      ...((next._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>),
    };
    if (key in items) {
      delete items[key];
      next = { ...next, _mp4Items: items };
      removed.push(key);
    }
    if (key === "rtng") dropFreeform(MP4_ADVISORY_ATOM);
  }
  return refreshDerived(releasePropertyKeys(next, removed));
}

/** Replace the exact freeform list; unrepresentable disk atoms stay untouched. */
export function setMp4FreeformStructure(
  tagData: Record<string, unknown>,
  entries: readonly RawMP4FreeformItem[],
): Record<string, unknown> {
  const before = groupFreeform(
    (tagData._mp4Freeform ?? []) as RawMP4FreeformItem[],
  );
  const after = entries.map((entry) => ({
    mean: entry.mean,
    name: entry.name,
    type: entry.type,
    value: new Uint8Array(entry.value),
  }));
  const afterGroups = groupFreeform(after);
  const removed: string[] = [];
  for (const key of before.keys()) {
    if (afterGroups.has(key)) continue;
    removed.push(key);
  }
  const next = releasePropertyKeys(
    { ...tagData, _mp4Freeform: after },
    removed,
  );
  return refreshDerived(next);
}

/**
 * C's `%.6g` (the MP4 RATING writer's format): six significant digits,
 * trailing zeros stripped, an exponent outside `[-4, 6)` with a signed
 * two-digit exponent (`1e-07`, `0.333333`, `0.8`).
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

/** The exact RATING atom this handle wrote, if the channel was superseded. */
export function mp4RatingState(tagData: Record<string, unknown>): {
  changed: boolean;
  value: string | undefined;
} {
  if (pairKindOf(tagData) !== "mp4") {
    return { changed: false, value: undefined };
  }
  if (!mp4ChangedAtoms(tagData).has(MP4_RATING_ATOM)) {
    return { changed: false, value: undefined };
  }
  const entry = ((tagData._mp4Freeform ?? []) as RawMP4FreeformItem[]).find(
    (item) => freeformAtomKey(item) === MP4_RATING_ATOM,
  );
  return {
    changed: true,
    value: entry?.type === 1 ? textDecoder.decode(entry.value) : undefined,
  };
}

/** Write (or remove) the MP4 RATING atom the public rating mirrors. */
export function setMp4RatingAtom(
  tagData: Record<string, unknown>,
  rating: number | undefined,
): Record<string, unknown> {
  const parts = splitFreeformAtom(MP4_RATING_ATOM);
  if (parts === undefined) return tagData;
  const entries = ((tagData._mp4Freeform ?? []) as RawMP4FreeformItem[]).filter(
    (entry) => entry.mean !== parts.mean || entry.name !== parts.name,
  );
  if (rating !== undefined && Number.isFinite(rating)) {
    entries.push({
      mean: parts.mean,
      name: parts.name,
      type: 1,
      value: textEncoder.encode(formatRating(rating)),
    });
  }
  return refreshDerived({ ...tagData, _mp4Freeform: entries });
}

/** Carry the saved state as the new baseline (the snapshot swap). */
export function structureCommitted(
  tagData: Record<string, unknown>,
): Record<string, unknown> {
  const tags = structureTags(tagData);
  return refreshDerived({
    ...tagData,
    [BASE_KEY]: cloneTags(tags),
    _mp4BaselineJson: mp4ExactJson(tagData),
  });
}

/** Binary values survive the JSON baseline as objects; normalize either form. */
export function bytesOf(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  const record = (value ?? {}) as Record<string, number>;
  const length =
    typeof (value as { length?: unknown })?.length === "number"
      ? (value as { length: number }).length
      : Object.keys(record).length;
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = record[i] ?? 0;
  return out;
}

export function mp4ExactJson(tagData: Record<string, unknown>): string {
  const items = (tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>;
  const freeform = (tagData._mp4Freeform ?? []) as RawMP4FreeformItem[];
  return JSON.stringify({ items, freeform });
}

/**
 * Exact MP4 atom edits: every changed item value or freeform group becomes one
 * atom edit. A property write that owns an atom's field already synced the
 * item, so this is the whole exact-atom delta.
 */
export function mp4AtomDelta(
  tagData: Record<string, unknown>,
): { key: string; type: number; values: Uint8Array[] }[] {
  const baseline =
    typeof tagData._mp4BaselineJson === "string"
      ? tagData._mp4BaselineJson
      : '{"items":{},"freeform":[]}';
  const now = mp4ExactJson(tagData);
  if (baseline === now) return [];
  const encoder = new TextEncoder();
  const before = JSON.parse(baseline) as {
    items: Record<string, RawMP4ItemEntry>;
    freeform: RawMP4FreeformItem[];
  };
  const after = JSON.parse(now) as typeof before;
  // A standard atom the computed property delta writes is carried by that
  // delta (it preserves multi-value lists the single-value atom edit cannot);
  // it is skipped only while the item still agrees with the write.
  const written = new Map<string, readonly string[]>();
  for (const delta of structureDiff(tagData)) {
    if (delta.owner !== "MP4") continue;
    for (const entry of delta.entries) {
      // Pair components never ride the property delta (the save payload drops
      // them), so the exact atom edit is their only writer.
      if (isPairKey(entry.key)) continue;
      written.set(entry.key.toUpperCase(), entry.values);
    }
  }
  const edits: { key: string; type: number; values: Uint8Array[] }[] = [];
  const items = new Set([
    ...Object.keys(before.items),
    ...Object.keys(after.items),
  ]);
  for (const key of items) {
    const a = before.items[key];
    const b = after.items[key];
    if (a?.value === b?.value) continue;
    const property = MP4_ATOM_PROPERTY.get(key);
    const ownerKey =
      property !== undefined
        ? property
        : key === "rtng"
          ? "ITUNESADVISORY"
          : undefined;
    const ownerValues =
      ownerKey === undefined ? undefined : written.get(ownerKey.toUpperCase());
    // A property clear is ABSENT from the native property map, so it cannot
    // remove the atom: the exact removal edit is what clears it.
    if (
      b !== undefined &&
      ownerValues !== undefined &&
      ownerValues.length > 0 &&
      b.value === renderAtomText(key, ownerValues[0] ?? "")
    ) {
      continue;
    }
    edits.push({
      key,
      type: 1,
      values: b === undefined ? [] : [encoder.encode(b.value)],
    });
  }
  const atomKey = (item: RawMP4FreeformItem): string =>
    `----:${item.mean}:${item.name}`;
  const groups = (
    list: RawMP4FreeformItem[],
  ): Map<string, RawMP4FreeformItem[]> => {
    const map = new Map<string, RawMP4FreeformItem[]>();
    for (const item of list) {
      const key = atomKey(item);
      map.set(key, [...(map.get(key) ?? []), item]);
    }
    return map;
  };
  const beforeGroups = groups(before.freeform);
  const afterGroups = groups(after.freeform);
  for (const key of new Set([...beforeGroups.keys(), ...afterGroups.keys()])) {
    const a = beforeGroups.get(key) ?? [];
    const b = afterGroups.get(key) ?? [];
    const same =
      a.length === b.length &&
      a.every((item, index) => {
        const other = b[index];
        if (item.type !== other.type) return false;
        const left = bytesOf(item.value);
        const right = bytesOf(other.value);
        if (left.length !== right.length) return false;
        for (let i = 0; i < left.length; i++) {
          if (left[i] !== right[i]) return false;
        }
        return true;
      });
    if (same) continue;
    edits.push({
      key,
      type: b[0]?.type ?? a[0]?.type ?? 1,
      values: b.map((item) => bytesOf(item.value)),
    });
  }
  return edits;
}

/** A numeric/list property's current first value on the primary owner. */
export function primaryValue(
  tagData: Record<string, unknown>,
  key: string,
): string | undefined {
  const primary = primaryOwner(tagData);
  return structureTags(tagData)[primary]?.[key.toUpperCase()]?.[0];
}

function scalarField(
  tags: Record<string, Record<string, string[]>>,
  wire: string,
): string | undefined {
  for (const values of Object.values(tags)) {
    const entry = values[wire];
    if (entry === undefined) continue;
    const nonEmpty = entry.find((value) => value !== "");
    if (nonEmpty !== undefined) return nonEmpty;
  }
  return undefined;
}

/**
 * Recompute the derived read surface from `_tags`: primary properties,
 * `_basicSurface` (first non-empty tag per field, first value), its
 * multiplicity marker, and the union numeric scalars.
 */
export function refreshDerived(
  tagData: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...tagData };
  const owners = structureOwners(next);
  if (owners.length === 0) return tagData;
  const tags = effectiveTags(next);
  const previousView = Array.isArray(next[VIEW_KEY])
    ? (next[VIEW_KEY] as string[])
    : [];
  for (const key of previousView) delete next[key];
  const primary = primaryOwner(next);
  // remapKeysFromTagLib applies the alias precedence: a canonical spelling
  // wins over a legacy one regardless of map order, so ALBUMARTIST beats
  // ALBUM_ARTIST rather than whichever sorts last.
  const remapped: Record<string, string[]> = remapKeysFromTagLib(
    Object.fromEntries(
      Object.entries(tags[primary] ?? {}).filter(
        ([, values]) => values.length > 0,
      ),
    ),
  );
  // A property whose camelCase spelling collides with a structured channel
  // (LYRICS -> `lyrics`) belongs to the channel, never to the flat view: the
  // channel keeps its public shape and the owner value stays in `_tags`.
  const view: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(remapped)) {
    if (INTERNAL_KEYS.has(key)) continue;
    view[key] = values;
  }
  Object.assign(next, view);
  next[VIEW_KEY] = Object.keys(view);

  const fields: Record<string, string> = {};
  const multi: string[] = [];
  for (const wire of ["TITLE", "ARTIST", "ALBUM", "COMMENT", "GENRE"]) {
    for (const values of Object.values(tags)) {
      const entry = values[wire];
      if (entry === undefined) continue;
      const first = entry.find((value) => value !== "");
      if (first === undefined) continue;
      fields[fromTagLibKey(wire)] = first;
      if (entry.length > 1) multi.push(fromTagLibKey(wire));
      break;
    }
  }
  next._basicSurface = fields;
  next._basicSurfaceMulti = multi;

  const yearText = scalarField(tags, "DATE");
  const trackText = scalarField(tags, "TRACKNUMBER");
  const year =
    yearText === undefined ? 0 : Number.parseInt(yearText.slice(0, 4), 10) || 0;
  const track = trackText === undefined ? 0 : (parseLeadingInt(trackText) ?? 0);
  if (year > 0) next._scalarYear = year;
  else delete next._scalarYear;
  if (track > 0) next._scalarTrack = track;
  else delete next._scalarTrack;
  return next;
}
