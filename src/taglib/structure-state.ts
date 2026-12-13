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
  atomFields,
  atomsForField,
  MP4_ATOM_PROPERTY,
  splitFreeformAtom,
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

/** The exact atom names currently holding a field (captured before a write). */
export function ownedMp4Atoms(
  tagData: Record<string, unknown>,
  wireKey: string,
): { items: string[]; freeform: RawMP4FreeformItem[] } {
  if (tagData._pairValidation !== "mp4") return { items: [], freeform: [] };
  const identity = fromTagLibKey(toTagLibKey(wireKey));
  const items = Object.keys(
    (tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>,
  ).filter((atom) => atomFields(atom).includes(identity));
  const freeform = (
    (tagData._mp4Freeform ?? []) as RawMP4FreeformItem[]
  ).filter((entry) => {
    const atom = `----:${entry.mean}:${entry.name}`;
    return atomFields(atom, entry.type).includes(identity);
  });
  return { items, freeform };
}

/** The exact MP4 atoms a property write owns; the later write supersedes them. */
function dropOwnedMp4Atoms(
  tagData: Record<string, unknown>,
  wireKey: string,
): Record<string, unknown> {
  if (tagData._pairValidation !== "mp4") return tagData;
  const identity = fromTagLibKey(toTagLibKey(wireKey));
  const owns = (atom: string, type?: number): boolean =>
    atomFields(atom, type).includes(identity);
  const items = {
    ...((tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>),
  };
  let changed = false;
  for (const atom of Object.keys(items)) {
    if (!owns(atom)) continue;
    delete items[atom];
    changed = true;
  }
  const freeform = (tagData._mp4Freeform ?? []) as RawMP4FreeformItem[];
  const kept = freeform.filter((entry) => {
    const parts = splitFreeformAtom(`----:${entry.mean}:${entry.name}`);
    if (parts === undefined) return true;
    return !owns(`----:${entry.mean}:${entry.name}`, entry.type);
  });
  if (kept.length !== freeform.length) changed = true;
  return changed
    ? { ...tagData, _mp4Items: items, _mp4Freeform: kept }
    : tagData;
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
): Record<string, unknown> {
  const captured = ownedMp4Atoms(tagData, key);
  tagData = dropOwnedMp4Atoms(tagData, key);
  const tags = structureTags(tagData);
  for (const target of owner === null ? ownerNames(tagData) : [owner]) {
    setOwnerValue(tags, target, key, values);
  }
  const next: Record<string, unknown> = { ...tagData, [TAGS_KEY]: tags };
  return refreshDerived(
    next._pairValidation === "mp4"
      ? syncMp4Item(next, key, values?.[0], captured)
      : next,
  );
}

/** A property-map write (File::setProperties) reaches the format subset. */
export function writeToOwners(
  tagData: Record<string, unknown>,
  targets: readonly string[],
  key: string,
  values: readonly string[] | null,
): Record<string, unknown> {
  const captured = ownedMp4Atoms(tagData, key);
  tagData = dropOwnedMp4Atoms(tagData, key);
  const tags = structureTags(tagData);
  for (const owner of targets) setOwnerValue(tags, owner, key, values);
  const next: Record<string, unknown> = { ...tagData, [TAGS_KEY]: tags };
  return refreshDerived(
    next._pairValidation === "mp4"
      ? syncMp4Item(next, key, values?.[0], captured)
      : next,
  );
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
  return total === "0" ? number : `${number}/${total}`;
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
  const baselineRaw =
    typeof tagData._mp4BaselineJson === "string"
      ? (JSON.parse(tagData._mp4BaselineJson) as {
          items?: Record<string, RawMP4ItemEntry>;
        })
      : {};
  const paired = splitPair(baselineRaw.items?.[atom]?.value ?? "");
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
  const write = (value: string): Record<string, unknown> => {
    items[atom] = {
      value,
      ...(items[atom]?.property !== undefined
        ? { property: items[atom].property }
        : {}),
    };
    return refreshDerived({ ...tagData, _mp4Items: items });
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
      return write(`0/${edit.total[0]}`);
    }
    return remove();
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
    if (parts.length === 2) return write(`${parts[0]}/${parts[1]}`);
    const number = parts[0];
    // A total from the same operation joins the bare numerator.
    if (edit.total !== undefined && edit.total.length === 1) {
      validateInt(edit.total[0]);
      return write(`${number}/${edit.total[0]}`);
    }
    // A denominator this handle staged joins it; the loaded one does not.
    const staged =
      current.total !== "0" && current.total !== paired.total
        ? current.total
        : "0";
    return write(renderPair(number, staged));
  }
  if (edit.totalClear === true) {
    if (edit.number !== undefined) {
      if (edit.number.length !== 1) throw ambiguous();
      validateInt(edit.number[0]);
      return write(edit.number[0]);
    }
    if (current.number === "") return remove();
    validateInt(current.number);
    return write(current.number);
  }
  if (edit.total !== undefined && edit.total.length === 1) {
    validateInt(edit.total[0]);
    const number =
      edit.number?.[0] ?? (current.number === "" ? "0" : current.number);
    validateInt(number);
    return write(`${number}/${edit.total[0]}`);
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

/** Whether any owner value differs from the baseline. */
export function structureDirty(tagData: Record<string, unknown>): boolean {
  return structureDiff(tagData).length > 0;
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
  const edits: { key: string; type: number; values: Uint8Array[] }[] = [];
  const items = new Set([
    ...Object.keys(before.items),
    ...Object.keys(after.items),
  ]);
  for (const key of items) {
    const a = before.items[key];
    const b = after.items[key];
    if (a?.value === b?.value) continue;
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

/** Sync the exact MP4 item a property edit owns (removeMP4Item + title). */
export function syncMp4Item(
  tagData: Record<string, unknown>,
  wireKey: string,
  value: string | undefined,
  captured: { items: string[]; freeform: RawMP4FreeformItem[] } = {
    items: [],
    freeform: [],
  },
): Record<string, unknown> {
  const items = {
    ...((tagData._mp4Items ?? {}) as Record<string, RawMP4ItemEntry>),
  };
  let changed = false;
  for (const [name, entry] of Object.entries(items)) {
    if (entry.property !== wireKey) continue;
    changed = true;
    if (value === undefined || value === "") delete items[name];
    else items[name] = { ...entry, value };
  }
  const pairOrAdvisory =
    wireKey === "ITUNESADVISORY" ||
    wireKey === "TRACKNUMBER" ||
    wireKey === "DISCNUMBER";
  if (!pairOrAdvisory && value !== undefined && value !== "") {
    // A property write recreates its owned atom (the later write wins over an
    // earlier removal), landing on the captured spelling when the file had one
    // so Apple's casing survives a read-modify-write.
    const capturedItem = captured.items.find((atom) => !items[atom]);
    const freeformEntry = captured.freeform.find(
      (entry) =>
        !((tagData._mp4Freeform ?? []) as RawMP4FreeformItem[]).some(
          (current) =>
            current.mean === entry.mean && current.name === entry.name,
        ),
    );
    if (capturedItem !== undefined) {
      items[capturedItem] = { value, property: wireKey };
      return { ...tagData, _mp4Items: items };
    }
    if (freeformEntry !== undefined) {
      const freeform = [
        ...((tagData._mp4Freeform ?? []) as RawMP4FreeformItem[]),
        {
          mean: freeformEntry.mean,
          name: freeformEntry.name,
          type: 1,
          value: new TextEncoder().encode(value),
        },
      ];
      return { ...tagData, _mp4Freeform: freeform };
    }
    if (!changed) {
      const atom = atomsForField(wireKey)[0];
      if (atom !== undefined) {
        if (atom.startsWith("----:")) {
          const parts = splitFreeformAtom(atom);
          if (parts !== undefined) {
            const freeform = [
              ...((tagData._mp4Freeform ?? []) as RawMP4FreeformItem[]),
              {
                mean: parts.mean,
                name: parts.name,
                type: 1,
                value: new TextEncoder().encode(value),
              },
            ];
            return { ...tagData, _mp4Freeform: freeform };
          }
        }
        items[atom] = { value, property: wireKey };
        changed = true;
      }
    }
  }
  return changed ? { ...tagData, _mp4Items: items } : tagData;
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
  tagData: Record<string, unknown>,
  wire: string,
): string | undefined {
  for (const owner of structureOwners(tagData)) {
    const values = structureTags(tagData)[owner.name]?.[wire];
    if (values === undefined) continue;
    const nonEmpty = values.find((value) => value !== "");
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
  const tags = structureTags(next);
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
    for (const owner of owners) {
      const values = tags[owner.name]?.[wire];
      if (values === undefined) continue;
      const first = values.find((value) => value !== "");
      if (first === undefined) continue;
      fields[fromTagLibKey(wire)] = first;
      if (values.length > 1) multi.push(fromTagLibKey(wire));
      break;
    }
  }
  next._basicSurface = fields;
  next._basicSurfaceMulti = multi;

  const yearText = scalarField(next, "DATE");
  const trackText = scalarField(next, "TRACKNUMBER");
  const year =
    yearText === undefined ? 0 : Number.parseInt(yearText.slice(0, 4), 10) || 0;
  const track = trackText === undefined ? 0 : (parseLeadingInt(trackText) ?? 0);
  if (year > 0) next._scalarYear = year;
  else delete next._scalarYear;
  if (track > 0) next._scalarTrack = track;
  else delete next._scalarTrack;
  return next;
}
