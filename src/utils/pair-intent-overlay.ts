/**
 * @fileoverview The staged pair read overlay (plan §B2).
 *
 * Before a save, both adapters' read surfaces overlay exactly the staged
 * slots: a raw key shows the raw values, the number slot shows the canonical
 * raw key with the number values, the total slot shows the total key. The
 * overlay never folds, never reads an owner to invent a counterpart, and
 * never synthesizes "n/t". A clear removes the canonical key AND every alias
 * spelling that projects to the component, so a stale alias cannot resurface.
 *
 * The overlay is display-only; no write path reads it.
 */

import { parseLeadingInt } from "./mirror-fields.ts";
import {
  PAIR_FAMILIES,
  PAIR_SPECS,
  type PairFamily,
  type PairIntentState,
  type PairSlot,
  type PairSpec,
} from "./pair-intent-types.ts";

function upperKeys(keys: Iterable<string>): Set<string> {
  return new Set([...keys].map((key) => key.toUpperCase()));
}

/** Delete every key that projects to one pair component. */
function maskComponent(
  target: Record<string, unknown>,
  names: readonly string[],
): void {
  const wanted = upperKeys(names);
  for (const key of Object.keys(target)) {
    if (wanted.has(key.toUpperCase())) delete target[key];
  }
}

function numberNames(spec: PairSpec): string[] {
  return [spec.numberWire, spec.rawField, ...spec.numberAliases];
}

function totalNames(spec: PairSpec): string[] {
  return [spec.totalWire, spec.totalField, ...spec.totalAliases];
}

function effectiveNumber(intent: PairIntentState[PairFamily]): PairSlot {
  if (intent.raw.state !== "absent") return intent.raw;
  return intent.number;
}

function overlayNumber(
  next: Record<string, unknown>,
  family: PairFamily,
  intent: PairIntentState[PairFamily],
  wire: boolean,
): void {
  const spec = PAIR_SPECS[family];
  const slot = effectiveNumber(intent);
  if (slot.state === "absent") return;
  maskComponent(next, numberNames(spec));
  // A staged number owns the track scalar: the union mirror must not survive
  // a staged clear or show the pre-write numerator.
  if (!wire && family === "track") delete next._scalarTrack;
  if (slot.state === "clear") {
    if (!wire) delete next[spec.numericMirror ?? ""];
    return;
  }
  const values = [...slot.values];
  next[wire ? spec.numberWire : spec.rawField] = values;
  if (wire || spec.numericMirror === undefined) return;
  const narrowed = parseLeadingInt(values[0] ?? "");
  if (narrowed === undefined) delete next[spec.numericMirror];
  else next[spec.numericMirror] = narrowed;
}

function overlayTotal(
  next: Record<string, unknown>,
  family: PairFamily,
  intent: PairIntentState[PairFamily],
  wire: boolean,
): void {
  const spec = PAIR_SPECS[family];
  const slot = intent.total;
  if (slot.state === "absent") return;
  maskComponent(next, totalNames(spec));
  if (slot.state === "values") {
    next[wire ? spec.totalWire : spec.totalField] = [...slot.values];
  }
}

/**
 * Apply the staged slots to a property snapshot. WASI's tagData is
 * camel-keyed; Embind's raw property map is wire-keyed (`wireKeys: true`).
 * An all-absent family leaves the snapshot's keys untouched.
 */
export function applyPairOverlay<T extends Record<string, unknown>>(
  tagData: T,
  state: PairIntentState,
  wireKeys = false,
): T {
  const next: Record<string, unknown> = { ...tagData };
  const wire = wireKeys;
  for (const family of PAIR_FAMILIES) {
    overlayNumber(next, family, state[family], wire);
    overlayTotal(next, family, state[family], wire);
  }
  return next as T;
}
