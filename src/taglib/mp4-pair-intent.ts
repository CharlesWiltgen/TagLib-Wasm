/**
 * @fileoverview MP4's exact-atom pair resolution (plan §B1/B2, §D row 7).
 *
 * MP4 keeps its exact-atom log as the ordered write plan. The component slots
 * resolve against an independently retained baseline: the original atom with
 * pending exact `setMP4Item` replacements/removals applied. A typed numerator
 * inherits that baseline denominator; a raw bare numerator replaces the pair;
 * a supplied total or total clear supplied in a later operation supersedes an
 * earlier raw complete pair's denominator. One resolved atom edit is emitted
 * at the last effective pair operation's position.
 */

import {
  PAIR_FAMILIES,
  pairIntentFromWire,
  pairIntentWire,
  stagePairOperation,
  type PairFamily,
  type PairIntentState,
  type PairIntentTransfer,
  type PairSlot,
  type PairWriteUpdate,
} from "../utils/pair-intent.ts";
import { withAtomEdit, type AtomEditLog } from "./mp4-atom-edits.ts";

const encoder = new TextEncoder();

/** The pair atom per family. */
export const PAIR_ATOMS: Readonly<Record<PairFamily, string>> = {
  track: "trkn",
  disc: "disk",
};

/** A baseline value, or null when the atom did not exist. */
export type Mp4Baseline = Map<PairFamily, string | null>;

export interface Mp4PairChange {
  readonly family: PairFamily;
  readonly atom: string;
  /**
   * Atom text, null to remove the atom, or undefined when the final intent
   * needs no atom at all (the superseded resolved edit must be dropped).
   */
  readonly value: string | null | undefined;
}

function pairParts(value: string): { number: string; total: number } {
  const slash = value.indexOf("/");
  const numberText = slash === -1 ? value : value.slice(0, slash);
  const totalText = slash === -1 ? "" : value.slice(slash + 1);
  const number = Number.parseInt(numberText, 10);
  const total = Number.parseInt(totalText, 10);
  return {
    number: Number.isNaN(number) ? "0" : String(number),
    total: Number.isNaN(total) ? 0 : total,
  };
}

function join(number: string, total: number): string {
  return `${number}/${total}`;
}

function effectiveNumerator(intent: PairIntentState[PairFamily]): PairSlot {
  return intent.raw.state !== "absent" ? intent.raw : intent.number;
}

/**
 * Resolve one family against its exact baseline. `undefined` means no atom
 * change is needed (a total clear with no atom creates nothing).
 */
function resolveFamily(
  intent: PairIntentState[PairFamily],
  baseline: string | null | undefined,
): string | null | undefined {
  const numerator = effectiveNumerator(intent);
  const total = intent.total;
  const base =
    baseline === undefined || baseline === null
      ? undefined
      : pairParts(baseline);

  if (numerator.state === "absent" && total.state === "absent")
    return undefined;
  if (numerator.state === "clear") {
    if (total.state === "values") return join("0", Number(total.values[0]));
    return null;
  }
  if (numerator.state === "values") {
    const text = numerator.values[0] ?? "";
    const slash = text.indexOf("/");
    if (slash !== -1) {
      const numberText = text.slice(0, slash);
      const rawTotal = text.slice(slash + 1);
      if (total.state === "values" && total.seq > numerator.seq) {
        return join(numberText, Number(total.values[0]));
      }
      if (total.state === "clear" && total.seq > numerator.seq) {
        return join(numberText, 0);
      }
      return text; // raw complete pair wins
    }
    if (intent.raw.state === "values") {
      // A bare raw numerator replaces the pair and clears the old total.
      return total.state === "values"
        ? join(text, Number(total.values[0]))
        : join(text, 0);
    }
    if (total.state === "values") return join(text, Number(total.values[0]));
    if (total.state === "clear") return join(text, 0);
    return join(text, base?.total ?? 0);
  }
  if (total.state === "values") {
    return join(base?.number ?? "0", Number(total.values[0]));
  }
  if (total.state === "clear") {
    if (baseline === null || baseline === undefined) return undefined;
    return join(base?.number ?? "0", 0);
  }
  return undefined;
}

export function createMp4Baseline(): Mp4Baseline {
  return new Map();
}

/** Initialize a family's baseline from the original atom value. */
export function ensureMp4Baseline(
  baseline: Mp4Baseline,
  family: PairFamily,
  readAtom: (atom: string) => string,
): void {
  if (baseline.has(family)) return;
  const value = readAtom(PAIR_ATOMS[family]);
  baseline.set(family, value === "" ? null : value);
}

/**
 * Resolve the families a public operation touched. Caller: stage the intent
 * first (intrinsic validation included), then resolve the atom edits.
 */
export function resolveMp4PairChanges(
  intent: PairIntentState,
  baseline: Mp4Baseline,
  families: readonly PairFamily[],
): Mp4PairChange[] {
  const changes: Mp4PairChange[] = [];
  for (const family of PAIR_FAMILIES) {
    if (!families.includes(family)) continue;
    // Every touched family yields a change: `undefined` supersedes an earlier
    // resolved edit when the final intent needs no atom (no-atom total clear).
    const value = resolveFamily(intent[family], baseline.get(family));
    changes.push({ family, atom: PAIR_ATOMS[family], value });
  }
  return changes;
}

/** Stage one operation and return the resolved atom changes. */
export function stageMp4PairOperation(
  intent: PairIntentState,
  baseline: Mp4Baseline,
  update: PairWriteUpdate,
  readAtom: (atom: string) => string,
): { intent: PairIntentState; changes: Mp4PairChange[] } {
  const families = PAIR_FAMILIES.filter(
    (family) => update[family] !== undefined,
  );
  // Validate the whole candidate BEFORE touching the baseline (plan §A4):
  // a rejected operation must leave every slot, baseline and atom-log entry
  // exactly as it was (review Critical A4).
  const next = stagePairOperation(intent, update, "mp4");
  for (const family of families) {
    ensureMp4Baseline(baseline, family, readAtom);
  }
  return {
    intent: next,
    changes: resolveMp4PairChanges(next, baseline, families),
  };
}

/** Reset one family's component slots (an exact item edit supersedes them). */
export function resetMp4PairFamily(
  intent: PairIntentState,
  baseline: Mp4Baseline,
  family: PairFamily,
  value: string | null,
): PairIntentState {
  baseline.set(family, value);
  const current = intent[family];
  return {
    ...intent,
    [family]: {
      raw: { state: "absent" },
      number: { state: "absent" },
      total: { state: "absent" },
      nextSeq: current.nextSeq,
    },
  };
}

/** Validate an exact `trkn`/`disk` value (empty means remove, handled first). */
export function isValidMp4PairValue(value: string): boolean {
  const parts = value.split("/");
  const valid = (text: string): boolean => {
    if (!/^[0-9]+$/.test(text)) return false;
    const parsed = Number.parseInt(text, 10);
    return parsed >= 0 && parsed <= 32767;
  };
  if (parts.length === 1) return valid(parts[0]);
  return parts.length === 2 && valid(parts[0]) && valid(parts[1]);
}

export function mp4PairTransfer(
  intent: PairIntentState,
  baseline: Mp4Baseline,
): PairIntentTransfer {
  const exact: Partial<Record<PairFamily, string | null>> = {};
  for (const [family, value] of baseline) exact[family] = value;
  return { entries: pairIntentWire(intent), exact };
}

export function loadMp4PairTransfer(
  baseline: Mp4Baseline,
  transfer: PairIntentTransfer,
): PairIntentState {
  baseline.clear();
  const exact = transfer.exact;
  for (const family of PAIR_FAMILIES) {
    if (exact !== undefined && Object.hasOwn(exact, family)) {
      baseline.set(family, exact[family] ?? null);
    }
  }
  return pairIntentFromWire(transfer.entries);
}

/** Apply resolved pair changes to the exact-atom log (last op position). */
export function withMp4PairChanges(
  log: AtomEditLog,
  changes: readonly Mp4PairChange[],
): AtomEditLog {
  let next = log;
  for (const change of changes) {
    if (change.value === undefined) {
      // The final intent needs no atom. Only a previously resolved edit needs
      // superseding; with no earlier edit nothing was ever applied.
      if (!next.has(change.atom)) continue;
      next = withAtomEdit(next, { key: change.atom, type: 1, values: [] });
      continue;
    }
    next = withAtomEdit(next, {
      key: change.atom,
      type: 1,
      values: change.value === null ? [] : [encoder.encode(change.value)],
    });
  }
  return next;
}

/**
 * An exact `setMP4Item("trkn"|"disk", value)` / removal: a new baseline that
 * supersedes every earlier pair component for the family. `value` null
 * removes the atom.
 */
export function applyExactMp4Pair(
  pairIntent: PairIntentState,
  baseline: Mp4Baseline,
  log: AtomEditLog,
  family: PairFamily,
  value: string | null,
): { pairIntent: PairIntentState; log: AtomEditLog } {
  return {
    pairIntent: resetMp4PairFamily(pairIntent, baseline, family, value),
    log: withMp4PairChanges(log, [{ family, atom: PAIR_ATOMS[family], value }]),
  };
}
