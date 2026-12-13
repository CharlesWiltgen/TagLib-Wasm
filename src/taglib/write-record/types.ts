/**
 * The pending-write record both adapters populate AT THE SETTER (architecture
 * review, change 1). It is the one source a save reconstruction replays; no
 * replay step may read a value back from the editing handle.
 *
 * Structure versus surface: `writtenFields`, the DIIN intent, the numeric pair
 * state and the MP4 atom log are the transport records the save already
 * required. `structured` captures the arguments of the structured setters,
 * which the old getter-based reconstruction could only approximate (a newly
 * created MP3 POPM/SYLT/ETCO vanished; an MP4 chapter style "both" collapsed
 * to "quicktime").
 */

import type {
  RawChapter,
  RawEventTimingCodes,
  RawLyrics,
  RawPicture,
  RawSynchronizedLyrics,
} from "../../wasm.ts";
import type { AtomEditLog } from "../mp4-atom-edits.ts";
import type { Mp4Baseline } from "../mp4-pair-intent.ts";
import type { DiinIntent } from "../../utils/diin-intent.ts";
import type { PairIntentState } from "../../utils/pair-intent.ts";

/** One rating as the handle receives it (optional fields not yet defaulted). */
export interface RawRating {
  rating: number;
  email?: string;
  counter?: number;
}

/**
 * One picture operation, in caller order. `set` replaces the list, `add`
 * appends to the target's own list (a partial source's list is incomplete,
 * so replaying the operation is the only faithful form), `remove` clears.
 */
export type PictureWrite =
  | { readonly kind: "set"; readonly pictures: readonly RawPicture[] }
  | { readonly kind: "add"; readonly picture: RawPicture }
  | { readonly kind: "remove" };

export interface ChapterWrite {
  readonly chapters: readonly RawChapter[];
  /** Exactly the `mp4ChapterStyle` the caller expressed ("both" included). */
  readonly style: string;
}

/** Every structured value captured at its setter; `undefined` = untouched. */
export interface StructuredWriteRecord {
  readonly pictureOps: PictureWrite[];
  ratings: readonly RawRating[] | undefined;
  lyrics: readonly RawLyrics[] | undefined;
  chapters: ChapterWrite | undefined;
  synchronizedLyrics: readonly RawSynchronizedLyrics[] | undefined;
  /** `null` is an explicit clear; `undefined` means the caller never wrote. */
  eventTimingCodes: RawEventTimingCodes | null | undefined;
  bextData: Uint8Array | null | undefined;
  ixml: string | null | undefined;
}

/**
 * One scope's pending write of a field. `values === null` is a clear; `seq`
 * orders the two scopes against each other.
 */
export interface ScopedFieldWrite {
  readonly values: readonly string[] | null;
  readonly seq: number;
}

/**
 * One canonical field's pending writes, separated by TagLib entry point.
 *
 * A scalar `tag()` setter is `TagUnion::set*` and broadcasts to every tag in
 * the format's union; a property-map write follows the format's
 * `File::setProperties` subset. The two scopes write DIFFERENT physical tags,
 * so a later write of one scope must not erase the earlier write of the other
 * on the owners only the earlier one reached: both are kept until the save
 * expands them per owner in `seq` order.
 */
export interface FieldWrite {
  /** The latest write of either scope (the staged read). */
  readonly values: readonly string[] | null;
  /** The last scalar `tag()` setter, when the caller used one. */
  readonly scalar?: ScopedFieldWrite;
  /** The last property-map write, when the caller used one. */
  readonly property?: ScopedFieldWrite;
}

/**
 * The complete pending state a save reconstructs from. Both adapters keep one;
 * `getWriteRecord()` hands it to the shared replay.
 */
export interface WriteRecord {
  /** Pending writes per canonical field, split by TagLib entry point. */
  writtenFields: Map<string, FieldWrite>;
  /** Monotonic sequence for the two scopes' entries. */
  nextFieldSeq: number;
  /** DIIN's last representable title/artist write (DSDIFF only). */
  diinIntent: DiinIntent;
  pairIntent: PairIntentState;
  mp4Baseline: Mp4Baseline;
  atomEdits: AtomEditLog;
  /** Per-ID raw ID3v2 replacements (an empty list removes every frame). */
  stagedId3v2Frames: Map<string, readonly Uint8Array[]>;
  stagedId3Strip: { v1: boolean; v2: boolean } | undefined;
  mp4ItemValues: Record<string, string> | undefined;
  mp4ItemRemovals: readonly string[] | undefined;
  structured: StructuredWriteRecord;
}
