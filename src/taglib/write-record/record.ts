/**
 * Capture-at-the-setter reducers for the pending-write record.
 *
 * Each adapter calls one of these with the EXACT arguments of the public
 * operation, before or alongside applying it to its own live state. The record
 * never consults a read surface; a save reconstruction replays it verbatim.
 */

import { createPairIntentState } from "../../utils/pair-intent.ts";
import type {
  RawChapter,
  RawEventTimingCodes,
  RawSynchronizedLyrics,
} from "../../wasm.ts";
import { createMp4Baseline } from "../mp4-pair-intent.ts";
import type {
  PictureWrite,
  RawRating,
  StructuredWriteRecord,
  WriteRecord,
} from "./types.ts";

/** The channel names `isFieldDirty` reports on (the handle's public fields). */
const STRUCTURED_CHANNELS: Readonly<Record<string, true>> = {
  pictures: true,
  ratings: true,
  chapters: true,
  synchronizedLyrics: true,
  eventTimingCodes: true,
  bextData: true,
  ixml: true,
};

export function createStructuredWriteRecord(): StructuredWriteRecord {
  return {
    pictureOps: [],
    ratings: undefined,
    lyrics: undefined,
    chapters: undefined,
    synchronizedLyrics: undefined,
    eventTimingCodes: undefined,
    bextData: undefined,
    ixml: undefined,
  };
}

export function createWriteRecord(): WriteRecord {
  return {
    writtenFields: new Map(),
    diinIntent: new Map(),
    pairIntent: createPairIntentState(),
    mp4Baseline: createMp4Baseline(),
    atomEdits: new Map(),
    mp4ItemNames: new Set(),
    stagedId3v2Frames: new Map(),
    stagedId3Strip: undefined,
    mp4ItemValues: undefined,
    mp4ItemRemovals: undefined,
    structured: createStructuredWriteRecord(),
  };
}

/** Drop every pending write after a commit or a fresh load (`§B3.7`). */
export function clearWriteRecord(record: WriteRecord): void {
  record.writtenFields.clear();
  record.diinIntent.clear();
  record.pairIntent = createPairIntentState();
  record.mp4Baseline.clear();
  record.atomEdits = new Map();
  record.mp4ItemNames.clear();
  record.stagedId3v2Frames.clear();
  record.stagedId3Strip = undefined;
  record.mp4ItemValues = undefined;
  record.mp4ItemRemovals = undefined;
  clearStructuredWriteRecord(record.structured);
}

function clearStructuredWriteRecord(record: StructuredWriteRecord): void {
  record.pictureOps.length = 0;
  record.ratings = undefined;
  record.lyrics = undefined;
  record.chapters = undefined;
  record.synchronizedLyrics = undefined;
  record.eventTimingCodes = undefined;
  record.bextData = undefined;
  record.ixml = undefined;
}

/**
 * Whether the caller changed a structured channel. `undefined` for a name the
 * handle does not track (mirrors the old `isFieldDirty` contract).
 */
export function structuredChannelTouched(
  record: StructuredWriteRecord,
  channel: string,
): boolean | undefined {
  if (!Object.hasOwn(STRUCTURED_CHANNELS, channel)) return undefined;
  switch (channel) {
    case "pictures":
      return record.pictureOps.length > 0;
    case "ratings":
      return record.ratings !== undefined;
    case "chapters":
      return record.chapters !== undefined;
    case "synchronizedLyrics":
      return record.synchronizedLyrics !== undefined;
    case "eventTimingCodes":
      return record.eventTimingCodes !== undefined;
    case "bextData":
      return record.bextData !== undefined;
    default:
      return record.ixml !== undefined;
  }
}

function copyChapter(chapter: RawChapter): RawChapter {
  return { ...chapter };
}

/** Append one picture operation; set/add/remove keep caller order. */
export function recordPictureWrite(
  record: WriteRecord,
  op: PictureWrite,
): void {
  const pictures = record.structured;
  if (op.kind === "set") {
    pictures.pictureOps.push({
      kind: "set",
      pictures: op.pictures.map((picture) => ({ ...picture })),
    });
    return;
  }
  if (op.kind === "add") {
    pictures.pictureOps.push({ kind: "add", picture: { ...op.picture } });
    return;
  }
  pictures.pictureOps.push({ kind: "remove" });
}

export function recordRatings(
  record: WriteRecord,
  ratings: readonly RawRating[],
): void {
  record.structured.ratings = ratings.map((entry) => ({ ...entry }));
}

export function recordLyrics(
  record: WriteRecord,
  lyrics: readonly { text: string; description: string; language: string }[],
): void {
  record.structured.lyrics = lyrics.map((entry) => ({ ...entry }));
}

export function recordChapters(
  record: WriteRecord,
  chapters: readonly RawChapter[],
  style: string,
): void {
  record.structured.chapters = {
    chapters: chapters.map(copyChapter),
    style,
  };
}

export function recordSynchronizedLyrics(
  record: WriteRecord,
  entries: readonly RawSynchronizedLyrics[],
): void {
  record.structured.synchronizedLyrics = entries.map((entry) => ({
    ...entry,
    lines: entry.lines.map((line) => ({ ...line })),
  }));
}

export function recordEventTimingCodes(
  record: WriteRecord,
  codes: RawEventTimingCodes | null,
): void {
  record.structured.eventTimingCodes =
    codes === null
      ? null
      : { ...codes, events: codes.events.map((event) => ({ ...event })) };
}

export function recordBextData(
  record: WriteRecord,
  data: Uint8Array | null,
): void {
  record.structured.bextData = data === null ? null : new Uint8Array(data);
}

export function recordIxml(record: WriteRecord, data: string | null): void {
  record.structured.ixml = data;
}

/** Per-ID raw ID3v2 replacement (`[]` removes every frame with `id`). */
export function recordId3v2Frames(
  record: WriteRecord,
  id: string,
  bodies: readonly Uint8Array[],
): void {
  record.stagedId3v2Frames.set(
    id,
    bodies.map((body) => new Uint8Array(body)),
  );
}

/** Accumulate a pending FLAC ID3-strip directive (OR-merge). */
export function recordId3Strip(
  record: WriteRecord,
  opts: { v1: boolean; v2: boolean },
): void {
  record.stagedId3Strip = {
    v1: (record.stagedId3Strip?.v1 ?? false) || opts.v1,
    v2: (record.stagedId3Strip?.v2 ?? false) || opts.v2,
  };
}

export function recordMp4ItemValues(
  record: WriteRecord,
  values: Record<string, string>,
): void {
  record.mp4ItemValues = { ...values };
}

export function recordMp4ItemRemovals(
  record: WriteRecord,
  removals: readonly string[],
): void {
  record.mp4ItemRemovals = [...new Set(removals)];
}
