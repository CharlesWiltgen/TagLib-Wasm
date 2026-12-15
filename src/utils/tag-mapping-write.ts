/**
 * Write half of the typed PropertyMap bridge (taglib-saq6 split): TagInput
 * normalization and read-modify-write merges.
 */

import type { AudioFile } from "../taglib/audio-file-interface.ts";
import { TYPED_DATE_INTENT_KEY } from "../taglib/live-property-encoding.ts";
import type { PropertyMap, TagInput } from "../types.ts";
import { BASIC_FIELDS, NUMERIC_FIELDS } from "./tag-mapping-shared.ts";

interface PairSpec {
  readonly rawKey: "trackNumber" | "discNumber";
  readonly totalKey: "totalTracks" | "totalDiscs";
  readonly numericKey: "track" | "discNumber";
  /** Raw pair spelling in TagInput; absent when the field is numeric-only. */
  readonly rawInputKey?: "trackNumber";
}

/**
 * Reconcile one track/disc pair against the value the file already has. See
 * {@link reconcilePairFields} for the two rules this encodes.
 */
function reconcilePair(
  currentProps: PropertyMap,
  newProps: Record<string, string[] | undefined>,
  input: Partial<TagInput>,
  pair: PairSpec,
): void {
  const { rawKey, totalKey, numericKey, rawInputKey } = pair;
  const incoming = newProps[rawKey]?.[0];

  if (incoming?.includes("/")) {
    // The incoming pair is authoritative, so the separate total must be
    // REMOVED, not merely omitted: under WASI's merge model an absent key means
    // "unchanged", so dropping it would leave the file's stale total in place
    // to contradict the new pair. An empty list is the explicit clear.
    newProps[totalKey] = [];
    return;
  }

  // A total-only write is NOT paired here: the browser-side surface must not
  // synthesize TRACKNUMBER/DISCNUMBER from the read projection (that removed
  // APEv2 aliases and disabled ID3v1 comment preservation). The format-aware
  // native boundary carries the numerator only where the pair is coupled into
  // one field (MPEG/MP4, taglib_intpair.h).
  const rawInput = rawInputKey === undefined ? undefined : input[rawInputKey];
  if (input[totalKey] !== undefined && rawInput === undefined) return;

  // Only a bare typed number inherits the total the file already has. Disc has
  // no separate raw input spelling on TagInput, so its numeric edit must not
  // be mistaken for a raw replacement pair.
  const numericOnly = input[numericKey] !== undefined && rawInput === undefined;
  if (!numericOnly || incoming === undefined) return;
  const existing = currentProps[rawKey]?.[0];
  const slash = existing?.indexOf("/") ?? -1;
  if (existing !== undefined && slash !== -1) {
    newProps[rawKey] = [`${incoming}${existing.slice(slash)}`];
  }
}

/**
 * Reconcile the two ways a track/disc pair can be expressed, against the value
 * the file already has. Only this function has all three inputs — the current
 * properties, the normalized update, and the caller's original intent — which
 * is why neither `normalizeTagInput` (a pure transform, blind to the file) nor
 * the `tag()` surface (blind to the update) can do it.
 *
 * Two rules, both learned from getting them wrong:
 *
 *  - Setting only the NUMBER preserves an existing total. `tag().setTrack(5)`
 *    on a "3/12" yields "5/12", and `applyTags({track: 5})` used to yield "5" —
 *    the same intent producing different files.
 *  - A new raw pair supersedes any existing separate total. Spreading
 *    `currentProps` first meant a stale `totalTracks` of 5 could survive next
 *    to a new "3/12" and contradict it.
 */
function reconcilePairFields(
  currentProps: PropertyMap,
  newProps: Record<string, string[] | undefined>,
  input: Partial<TagInput>,
): void {
  const pairs: readonly PairSpec[] = [
    {
      rawKey: "trackNumber",
      totalKey: "totalTracks",
      numericKey: "track",
      rawInputKey: "trackNumber",
    },
    {
      rawKey: "discNumber",
      totalKey: "totalDiscs",
      numericKey: "discNumber",
    },
  ];

  for (const pair of pairs) {
    reconcilePair(currentProps, newProps, input, pair);
  }
}

/**
 * The property changes typed tag input makes to a file whose current map is
 * `currentProps`, WITHOUT touching the file. Only the changes: setProperties
 * merges on both backends, and re-sending an untouched field rewrites it under
 * its canonical spelling, which deleted an alias such as ORGANIZATION or EAN
 * (decision taglib-ry0r). Shared by {@link mergeTagUpdates} and the batch
 * writer, which folds raw wire-key entries into the same map so one
 * `setProperties` call carries every change (taglib-pmhp review).
 */
export function mergeTagUpdatesInto(
  currentProps: PropertyMap,
  tags: Partial<TagInput>,
): PropertyMap {
  const newProps = normalizeTagInput(tags);
  reconcilePairFields(currentProps, newProps, tags);
  return newProps;
}

/** True when the typed input names a track/disc pair field. */
export function hasPairIntent(tags: Partial<TagInput>): boolean {
  return (
    tags.track !== undefined ||
    tags.trackNumber !== undefined ||
    tags.totalTracks !== undefined ||
    tags.discNumber !== undefined ||
    tags.totalDiscs !== undefined
  );
}

/**
 * MP4's flattened property projection can carry a freeform TRACKNUMBER twin
 * beside the standard trkn/disk pair. Read each pair from its live atom so
 * number-only reconciliation never inherits a twin's denominator.
 */
export function exactPairProperties(
  file: AudioFile,
  props: PropertyMap,
): PropertyMap {
  if (!file.isMP4()) return props;
  const next: PropertyMap = { ...props };
  for (const [rawKey, atom] of [
    ["trackNumber", "trkn"],
    ["discNumber", "disk"],
  ] as const) {
    const exact = file.getMP4Item(atom);
    if (exact === undefined) delete next[rawKey];
    else next[rawKey] = [exact];
  }
  return next;
}

export function mergeTagUpdates(
  file: AudioFile,
  tags: Partial<TagInput>,
): void {
  const current = hasPairIntent(tags)
    ? exactPairProperties(file, file.properties())
    : {};
  const update = mergeTagUpdatesInto(current, tags);
  if (tags.date !== undefined || tags.year !== undefined) {
    update[TYPED_DATE_INTENT_KEY] = ["1"];
  }
  file.setProperties(update);
}

/** Apply the basic text fields. */
function applyBasicInput(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  for (const field of [
    "title",
    "artist",
    "album",
    "comment",
    "genre",
  ] as const) {
    const val = input[field];
    if (val === undefined) continue;
    props[field] = Array.isArray(val) ? val : [val];
  }
}

/** Year/date and the numeric/raw track pair, with raw values winning. */
function applyDateAndTrack(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  if (input.year !== undefined) {
    props.date = [String(input.year)];
  }
  // `date` carries full precision and wins over the numeric `year` when both
  // are set (taglib-bk7).
  if (input.date !== undefined) {
    props.date = Array.isArray(input.date) ? input.date : [input.date];
  }
  if (input.track !== undefined) {
    props.trackNumber = [String(input.track)];
  }
  // `trackNumber` carries the raw string ("03", "3/12") and wins over the
  // numeric `track` when both are set, exactly as `date` wins over `year`.
  // Explicit rather than relying on the generic loop below running later.
  if (input.trackNumber !== undefined) {
    props.trackNumber = Array.isArray(input.trackNumber)
      ? input.trackNumber
      : [input.trackNumber];
  }
}

/** Apply one non-basic input field with its typed-to-wire conversion. */
function applyExtendedField(
  field: string,
  val: unknown,
  props: Record<string, string[]>,
): void {
  if (field === "compilation") {
    props[field] = [val ? "1" : "0"];
  } else if (field === "advisory") {
    // Tri-state -> ITUNESADVISORY (taglib-an30): "unspecified" is an explicit
    // clear via the empty-list semantics (taglib-nc5). Anything else at
    // runtime is ignored — never guess destructively.
    if (val === "explicit") props.itunesAdvisory = ["1"];
    else if (val === "clean") props.itunesAdvisory = ["2"];
    else if (val === "unspecified") props.itunesAdvisory = [];
  } else if (field === "bpm") {
    // The typed surface treats BPM as an integer: the read side narrows any
    // wire value to its leading integer (parseLeadingInt), so a fractional
    // typed write would not round-trip — ID3v2 TBPM stores "120.5" verbatim
    // while MP4's tmpo atom int-converts, producing format-divergent files
    // from one input (taglib-ory8). Truncate toward zero here to mirror the
    // read-side narrowing, and every format agrees. The raw wire surface is
    // untouched: a raw setProperties({ BPM: ["120.5"] }) still stores the
    // decimal verbatim on text frames (ID3v2, Vorbis).
    props[field] = [String(Math.trunc(val as number))];
  } else if (Object.hasOwn(NUMERIC_FIELDS, field)) {
    props[field] = [String(val)];
  } else if (field === "r128TrackGain" || field === "r128AlbumGain") {
    // A number is decibels -> Q7.8 (dB x 256, rounded); a string[] is the raw
    // wire integer and passes through verbatim.
    props[field] = Array.isArray(val)
      ? (val as string[])
      : [String(Math.round((val as number) * 256))];
  } else if (typeof val === "string") {
    props[field] = [val];
  } else if (Array.isArray(val)) {
    props[field] = val as string[];
  }
}

/** Apply every non-basic input field. */
function applyExtendedInput(
  input: Partial<TagInput>,
  props: Record<string, string[]>,
): void {
  for (const [field, val] of Object.entries(input)) {
    if (Object.hasOwn(BASIC_FIELDS, field) || val === undefined) continue;
    // Read-only output of includeProperties (taglib-3s1f): a readTags() ->
    // applyTags() round-trip must not invent an EXTRAPROPERTIES wire key.
    if (field === "extraProperties") continue;
    applyExtendedField(field, val, props);
  }
}

/** Raw "n/total" already carries the total; never emit the derived field too. */
function suppressDerivedTotals(props: Record<string, string[]>): void {
  for (const [rawField, totalField] of [
    ["trackNumber", "totalTracks"],
    ["discNumber", "totalDiscs"],
  ] as const) {
    if (props[rawField]?.[0]?.includes("/")) delete props[totalField];
  }
}

export function normalizeTagInput(input: Partial<TagInput>): PropertyMap {
  const props: Record<string, string[]> = {};
  applyBasicInput(input, props);
  applyDateAndTrack(input, props);
  applyExtendedInput(input, props);
  // A raw "n/total" already carries the total, so do NOT also emit the derived
  // `totalTracks`/`totalDiscs`: that would store the total twice (in the pair
  // AND in a separate tag) on a readTags() -> applyTags() round-trip, since the
  // typed read derives them. Raw wins, as it does for date-over-year
  // (taglib-asg).
  suppressDerivedTotals(props);
  return props;
}
