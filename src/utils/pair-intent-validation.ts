/**
 * @fileoverview Intrinsic pair rejection (plan §A4).
 *
 * These are the only operation-time pair rejections: MP4's atom grammar and
 * multiplicity, and the folding primary owner's total/multiplicity rules.
 * Owner-dependent ambiguity and representability are save-time results.
 */

import { MetadataError } from "../errors/classes.ts";
import {
  PAIR_FAMILIES,
  PAIR_SPECS,
  PAIR_SLOTS,
  type PairFamily,
  type PairIntent,
  type PairIntentState,
  type PairSlot,
  type PairValidationKind,
} from "./pair-intent-types.ts";

function invalid(
  family: PairFamily,
  detail: string,
  code: string,
): MetadataError {
  const field = PAIR_SPECS[family].numberWire;
  return new MetadataError(
    "write",
    `Invalid ${family} number/total write: ${detail} (${code})`,
    field,
    { code },
  );
}

/** Optional leading zeroes, no sign or whitespace, 0..32767. */
function validMp4Integer(value: string): boolean {
  if (!/^[0-9]+$/.test(value)) return false;
  const parsed = Number.parseInt(value, 10);
  return parsed >= 0 && parsed <= 32767;
}

function validMp4Raw(value: string): boolean {
  const parts = value.split("/");
  if (parts.length === 1) return validMp4Integer(parts[0]);
  return (
    parts.length === 2 && validMp4Integer(parts[0]) && validMp4Integer(parts[1])
  );
}

function validateMp4Slot(
  family: PairFamily,
  slot: "raw" | "number" | "total",
  state: PairSlot,
): void {
  if (state.state !== "values") return;
  if (state.values.length > 1) {
    throw invalid(family, `${slot} has several values`, "AMBIGUOUS_VALUE");
  }
  const value = state.values[0] ?? "";
  const valid = slot === "raw" ? validMp4Raw(value) : validMp4Integer(value);
  if (!valid) {
    throw invalid(
      family,
      `${slot} value "${value}" is not an MP4 integer`,
      "INVALID_INPUT",
    );
  }
}

function checkFolding(family: PairFamily, intent: PairIntent): void {
  const total = intent.total;
  if (total.state !== "values") return;
  if (total.values.length > 1) {
    throw invalid(family, "total has several values", "AMBIGUOUS_VALUE");
  }
  for (const slot of [intent.raw, intent.number]) {
    if (slot.state === "values" && slot.values.length > 1) {
      throw invalid(
        family,
        "a total cannot pair with several numerators",
        "AMBIGUOUS_VALUE",
      );
    }
  }
}

/** Throw the operation-time rejection; nothing is staged on a throw. */
export function validatePairIntent(
  state: PairIntentState,
  kind: PairValidationKind,
): void {
  // Multiplicity across the COMPLETE candidate first, then the per-slot
  // grammar: a malformed single value must not mask an AMBIGUOUS_VALUE the
  // same operation also carries (plan §A4 rejection order).
  if (kind === "mp4") {
    for (const family of PAIR_FAMILIES) {
      const intent = state[family];
      for (const slot of PAIR_SLOTS) {
        const value = intent[slot];
        if (value.state === "values" && value.values.length > 1) {
          throw invalid(
            family,
            `${slot} has several values`,
            "AMBIGUOUS_VALUE",
          );
        }
      }
    }
    for (const family of PAIR_FAMILIES) {
      const intent = state[family];
      for (const slot of PAIR_SLOTS)
        validateMp4Slot(family, slot, intent[slot]);
    }
  }
  if (kind === "folding") {
    for (const family of PAIR_FAMILIES) checkFolding(family, state[family]);
  }
}
