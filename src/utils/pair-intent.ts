/**
 * @fileoverview The number/total component intent one handle stages.
 *
 * The rev-3 numeric model (plan §A) replaces the eager reducer with slots:
 * a public write records what the caller supplied (raw text, a typed number,
 * a total, or a clear) and the native owners resolve it at save time. Nothing
 * above an owner synthesizes "n/t": a caller's raw string is preserved
 * literally, and only a folding owner forms a pair at its own boundary.
 *
 * Every family (track, disc) has one effective numerator slot (`raw` or
 * `number`, never both) and one total slot. `seq` is the family-local public
 * operation counter: all assignments from one operation share it, so the
 * native planner can tell "the total arrived later" from "same operation".
 */

import { fromTagLibKey, toTagLibKey } from "../constants/properties.ts";
import {
  PAIR_FAMILIES,
  PAIR_SLOTS,
  type PairComponentUpdate,
  type PairFamily,
  type PairIntent,
  type PairIntentState,
  type PairIntentTransfer,
  type PairSlot,
  type PairValidationKind,
  type PairWireEntry,
  type PairWriteUpdate,
} from "./pair-intent-types.ts";
import { validatePairIntent } from "./pair-intent-validation.ts";
import { applyPairOverlay } from "./pair-intent-overlay.ts";

export type {
  PairFamily,
  PairIntentState,
  PairSlot,
  PairValidationKind,
  PairWireEntry,
  PairWriteUpdate,
  PairIntentTransfer,
};
export {
  PAIR_FAMILIES,
  createPairIntentState,
  pairFamilyTouched,
  pairIntentHasContent,
} from "./pair-intent-types.ts";
export { validatePairIntent };
export { applyPairOverlay };

const ABSENT: PairSlot = { state: "absent" };

type NumeratorUpdate =
  | { readonly kind: "raw"; readonly values: readonly string[] }
  | { readonly kind: "number"; readonly values: readonly string[] }
  | { readonly kind: "clear" };

function numeratorUpdate(
  update: PairComponentUpdate,
): NumeratorUpdate | undefined {
  if (update.raw !== undefined) {
    // A raw numerator wins over the typed one when one operation carries both
    // (TagInput.trackNumber over TagInput.track).
    return update.raw.length === 0
      ? { kind: "clear" }
      : { kind: "raw", values: update.raw };
  }
  if (update.number !== undefined) {
    return update.number.length === 0
      ? { kind: "clear" }
      : { kind: "number", values: update.number };
  }
  if (update.numeratorClear === true) return { kind: "clear" };
  return undefined;
}

function totalSlot(
  update: PairComponentUpdate,
  seq: number,
  tagSet: boolean,
): PairSlot | undefined {
  const scope = tagSet ? { tagSet: true as const } : {};
  if (update.total !== undefined) {
    return update.total.length === 0
      ? { state: "clear", seq, ...scope }
      : { state: "values", values: [...update.total], seq, ...scope };
  }
  if (update.totalClear === true) return { state: "clear", seq, ...scope };
  return undefined;
}

function stageFamily(
  intent: PairIntent,
  update: PairComponentUpdate,
  tagSet: boolean,
): PairIntent {
  // A synthetic typed component (`track`, from TagInput.track) is a scalar
  // setter even when it rides a setProperties-shaped call.
  const scope = tagSet || update.tagSet === true;
  // The scope is present only when it is a scalar tag() setter; a property
  // component omits it (matching the wire form).
  const scopeField = scope ? { tagSet: true as const } : {};
  if (update.familyClear === true) {
    const seq = intent.nextSeq + 1;
    return {
      raw: ABSENT,
      number: { state: "clear", seq, ...scopeField },
      total: { state: "clear", seq, ...scopeField },
      nextSeq: seq,
    };
  }
  const numerator = numeratorUpdate(update);
  const total = totalSlot(update, intent.nextSeq + 1, scope);
  if (numerator === undefined && total === undefined) return intent;
  const seq = intent.nextSeq + 1;
  let raw: PairSlot = intent.raw;
  let number: PairSlot = intent.number;
  let cleared = false;
  if (numerator?.kind === "raw") {
    raw = {
      state: "values",
      values: [...numerator.values],
      seq,
      ...scopeField,
    };
    number = ABSENT;
  } else if (numerator?.kind === "number") {
    number = {
      state: "values",
      values: [...numerator.values],
      seq,
      ...scopeField,
    };
    raw = ABSENT;
  } else if (numerator?.kind === "clear") {
    raw = ABSENT;
    number = { state: "clear", seq, ...scopeField };
    cleared = true;
  }
  // The numerator assignment is applied first, including its implicit sibling
  // total clear; an explicit total supplied by the SAME operation then wins.
  const nextTotal =
    total ??
    (cleared ? { state: "clear" as const, seq, ...scopeField } : intent.total);
  return { raw, number, total: nextTotal, nextSeq: seq };
}

/**
 * Stage one public operation. The candidate state is validated BEFORE it is
 * returned, so a rejection leaves the caller's state untouched.
 */
export function stagePairOperation(
  state: PairIntentState,
  update: PairWriteUpdate,
  kind: PairValidationKind = "separate",
  tagSet = false,
): PairIntentState {
  const next: PairIntentState = {
    track:
      update.track === undefined
        ? state.track
        : stageFamily(state.track, update.track, tagSet),
    disc:
      update.disc === undefined
        ? state.disc
        : stageFamily(state.disc, update.disc, tagSet),
  };
  validatePairIntent(next, kind);
  return next;
}

interface Candidate {
  readonly rank: number;
  readonly order: number;
  readonly values: readonly string[];
  readonly typed: boolean;
}

function consider(
  current: Candidate | undefined,
  rank: number,
  order: number,
  values: readonly string[],
  typed: boolean,
): Candidate {
  if (current !== undefined && rank < current.rank) return current;
  if (current !== undefined && rank === current.rank && order < current.order) {
    return current;
  }
  return { rank, order, values, typed };
}

type ComponentKey =
  | {
      readonly family: PairFamily;
      readonly total: false;
      readonly typed: boolean;
    }
  | {
      readonly family: PairFamily;
      readonly total: true;
      readonly typed: false;
    };

function componentKey(key: string): ComponentKey | undefined {
  const wire = toTagLibKey(fromTagLibKey(key)).toUpperCase();
  const track =
    wire === "TRACKNUMBER" || wire === "TRACKNUM" || wire === "TRACK";
  const disc = wire === "DISCNUMBER";
  // Synthetic typed keys: `track` (tag().setTrack / TagInput.track) and `disc`
  // (TagInput.discNumber). They carry numerator provenance without colliding
  // with the raw property spelling the caller may also write (review Important
  // A3/F1).
  if (key === "track") return { family: "track", total: false, typed: true };
  if (key === "disc") return { family: "disc", total: false, typed: true };
  if (track) return { family: "track", total: false, typed: false };
  if (disc) return { family: "disc", total: false, typed: false };
  if (wire === "TRACKTOTAL" || wire === "TOTALTRACKS") {
    return { family: "track", total: true, typed: false };
  }
  if (wire === "DISCTOTAL" || wire === "TOTALDISCS") {
    return { family: "disc", total: true, typed: false };
  }
  return undefined;
}

/** Whether `key` names one of the pair components the slots own. */
export function isPairComponentKey(key: string): boolean {
  return componentKey(key) !== undefined;
}

/**
 * A stable identity for one pair component ("track:number", "disc:total", ...).
 * Batch ingestion uses it to let a `properties` entry override a `tags` entry
 * for the same component before the spelling rank is applied (review
 * Important A3/F1).
 */
export function pairComponentIdentity(key: string): string | undefined {
  const component = componentKey(key);
  if (component === undefined) return undefined;
  return `${component.family}:${component.total ? "total" : "number"}`;
}

/**
 * Reduce the recognized pair spellings of one operation into slot updates.
 * Canonical spellings outrank aliases regardless of insertion order; the last
 * supplied equal-rank entry wins.
 */
export function pairUpdateFromEntries(
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): PairWriteUpdate {
  const numerators = new Map<PairFamily, Candidate>();
  const totals = new Map<PairFamily, Candidate>();
  let order = 0;
  for (const [key, values] of Object.entries(entries)) {
    if (values === undefined) continue;
    const component = componentKey(key);
    if (component === undefined) continue;
    const upper = key.toUpperCase();
    const canonical =
      upper === "TRACKNUMBER" ||
      upper === "TRACKTOTAL" ||
      upper === "DISCNUMBER" ||
      upper === "DISCTOTAL" ||
      key === "trackNumber" ||
      key === "discNumber" ||
      key === "totalTracks" ||
      key === "totalDiscs";
    const rank = component.typed ? 0 : canonical ? 2 : 1;
    const target = component.total ? totals : numerators;
    target.set(
      component.family,
      consider(
        target.get(component.family),
        rank,
        order,
        values,
        component.typed,
      ),
    );
    order += 1;
  }
  const update: PairWriteUpdate & {
    track?: PairComponentUpdate;
    disc?: PairComponentUpdate;
  } = {};
  for (const family of PAIR_FAMILIES) {
    const numerator = numerators.get(family);
    const total = totals.get(family);
    if (numerator === undefined && total === undefined) continue;
    const component: {
      raw?: readonly string[];
      number?: readonly string[];
      total?: readonly string[];
      tagSet?: boolean;
    } = {};
    if (numerator !== undefined) {
      component[numerator.typed ? "number" : "raw"] = numerator.values;
    }
    if (total !== undefined) component.total = total.values;
    // The synthetic `track`/`disc` key is only the typed NUMERATOR's
    // provenance (number slot, not raw). Write ownership is the call's TagLib
    // entry point, passed to stagePairOperation separately: a
    // setProperties({track}) follows File::setProperties like
    // setProperty("track"), while tag().setTrack is the TagUnion broadcast.
    update[family] = component;
  }
  return update;
}

/** One entry per non-absent slot, fixed family order then slot order. */
export function pairIntentWire(state: PairIntentState): PairWireEntry[] {
  const entries: PairWireEntry[] = [];
  for (const family of PAIR_FAMILIES) {
    const intent = state[family];
    for (const slot of PAIR_SLOTS) {
      const value = intent[slot];
      if (value.state === "absent") continue;
      entries.push({
        family,
        slot,
        values: value.state === "clear" ? [] : [...value.values],
        remove: value.state === "clear",
        seq: value.seq,
        ...(value.tagSet ? { tagSet: true as const } : {}),
      });
    }
  }
  return entries;
}

/** Rebuild the slots from a transferred wire form (save-as/reconstruct). */
export function pairIntentFromWire(
  entries: readonly PairWireEntry[],
): PairIntentState {
  const state: Record<PairFamily, PairIntent> = {
    track: { raw: ABSENT, number: ABSENT, total: ABSENT, nextSeq: 0 },
    disc: { raw: ABSENT, number: ABSENT, total: ABSENT, nextSeq: 0 },
  };
  for (const entry of entries) {
    const intent = state[entry.family];
    const scope = entry.tagSet === true ? { tagSet: true as const } : {};
    const slot: PairSlot = entry.remove
      ? { state: "clear", seq: entry.seq, ...scope }
      : {
          state: "values",
          values: [...entry.values],
          seq: entry.seq,
          ...scope,
        };
    state[entry.family] = {
      ...intent,
      [entry.slot]: slot,
      nextSeq: Math.max(intent.nextSeq, entry.seq),
    };
  }
  return state;
}
