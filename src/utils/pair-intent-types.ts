/**
 * @fileoverview Shared shapes for the rev-3 numeric component intent.
 *
 * Kept apart from the staging/validation/wire code so those modules can import
 * the types without a cycle (the design's plan §A2).
 */

export type PairFamily = "track" | "disc";
/**
 * One staged component. `tagSet` records the write's TagLib entry point: a
 * scalar `tag().setTrack` (TagUnion broadcast) sets it; a property-map
 * component (`setProperties({trackNumber})`) does not, so only the format's
 * `File::setProperties` owners receive it.
 */
export type PairSlot =
  | { readonly state: "absent" }
  | { readonly state: "clear"; readonly seq: number; readonly tagSet?: true }
  | {
      readonly state: "values";
      readonly values: readonly string[];
      readonly seq: number;
      readonly tagSet?: true;
    };

export interface PairIntent {
  readonly raw: PairSlot;
  readonly number: PairSlot;
  readonly total: PairSlot;
  readonly nextSeq: number;
}

export type PairIntentState = Readonly<Record<PairFamily, PairIntent>>;

/** The wire form: one entry per non-absent slot, in fixed family/slot order. */
export interface PairWireEntry {
  readonly family: PairFamily;
  readonly slot: "raw" | "number" | "total";
  readonly values: readonly string[];
  readonly remove: boolean;
  readonly seq: number;
  /** Present only for a scalar `tag().setTrack` component (a broadcast). */
  readonly tagSet?: true;
}

/**
 * The complete staged state a save-as/reconstruct transfers. `exact` is MP4's
 * pending exact-atom baseline (null = no atom); absent on the other formats.
 */
export interface PairIntentTransfer {
  readonly entries: readonly PairWireEntry[];
  readonly exact?: Partial<Record<PairFamily, string | null>>;
}

/** What one public operation supplies to one family's slots. */
export interface PairComponentUpdate {
  /** Raw numerator list; an empty list is a numerator clear. */
  readonly raw?: readonly string[];
  /** Typed numerator list; an empty list is a numerator clear. */
  readonly number?: readonly string[];
  /** Total list; an empty list is a total clear. */
  readonly total?: readonly string[];
  /** `setProperty(key,"")` / `removeProperty` numerator clear. */
  readonly numeratorClear?: boolean;
  /** `setProperty(total,"")` / `removeProperty` total clear. */
  readonly totalClear?: boolean;
  /** `setTrack(0)` and `clearTags()`: numerator and sibling total removal. */
  readonly familyClear?: boolean;
  /**
   * The operation came from a scalar `tag()` setter (a TagUnion broadcast), so
   * every slot it stages is written to every union tag. A property-map write
   * leaves this false.
   */
  readonly tagSet?: boolean;
}

export type PairWriteUpdate = Partial<Record<PairFamily, PairComponentUpdate>>;

export type PairValidationKind = "mp4" | "folding" | "separate";

/** The canonical owner projections of one family. */
export interface PairSpec {
  readonly numberWire: string;
  readonly totalWire: string;
  readonly rawField: string;
  readonly totalField: string;
  readonly numericMirror?: string;
  readonly numberAliases: readonly string[];
  readonly totalAliases: readonly string[];
}

export const PAIR_SPECS: Readonly<Record<PairFamily, PairSpec>> = {
  track: {
    numberWire: "TRACKNUMBER",
    totalWire: "TRACKTOTAL",
    rawField: "trackNumber",
    totalField: "totalTracks",
    numericMirror: "track",
    numberAliases: ["TRACKNUM", "TRACK"],
    totalAliases: ["TOTALTRACKS"],
  },
  disc: {
    numberWire: "DISCNUMBER",
    totalWire: "DISCTOTAL",
    rawField: "discNumber",
    totalField: "totalDiscs",
    numberAliases: [],
    totalAliases: ["TOTALDISCS"],
  },
};

export const PAIR_FAMILIES: readonly PairFamily[] = ["track", "disc"];
export const PAIR_SLOTS = ["raw", "number", "total"] as const;

const ABSENT: PairSlot = { state: "absent" };

export function createPairIntentState(): PairIntentState {
  return {
    track: { raw: ABSENT, number: ABSENT, total: ABSENT, nextSeq: 0 },
    disc: { raw: ABSENT, number: ABSENT, total: ABSENT, nextSeq: 0 },
  };
}

/** Whether one family has a non-absent slot. */
export function pairFamilyTouched(intent: PairIntent): boolean {
  return (
    intent.raw.state !== "absent" ||
    intent.number.state !== "absent" ||
    intent.total.state !== "absent"
  );
}

/** Whether any family has a non-absent slot. */
export function pairIntentHasContent(state: PairIntentState): boolean {
  return PAIR_FAMILIES.some((family) => pairFamilyTouched(state[family]));
}
