/**
 * Wire codecs for typed ID3v2 synchronized frames (SYLT/ETCO).
 *
 * The C++ boundary carries numeric enum values so the wire format does not
 * depend on a name table; the public surface maps the predefined values to
 * camelCase names and keeps everything else numeric.
 */

import type {
  EventTimingCodes,
  EtcoEventType,
  SynchronizedLyrics,
  SyltType,
} from "../types/synchronized.ts";
import type { RawEventTimingCodes, RawSynchronizedLyrics } from "../wasm.ts";

/** SYLT content types, indexed by their ID3v2 byte. */
const SYLT_TYPES: readonly SyltType[] = [
  "other",
  "lyrics",
  "textTranscription",
  "movement",
  "events",
  "chord",
  "trivia",
  "webpageUrls",
  "imageUrls",
];

const SYLT_TYPE_CODES = new Map<SyltType, number>(
  SYLT_TYPES.map((type, code) => [type, code]),
);

/** Predefined ETCO event types by their ID3v2 byte. */
const ETCO_EVENTS: Readonly<Record<number, EtcoEventType>> = {
  0x00: "padding",
  0x01: "endOfInitialSilence",
  0x02: "introStart",
  0x03: "mainPartStart",
  0x04: "outroStart",
  0x05: "outroEnd",
  0x06: "verseStart",
  0x07: "refrainStart",
  0x08: "interludeStart",
  0x09: "themeStart",
  0x0a: "variationStart",
  0x0b: "keyChange",
  0x0c: "timeChange",
  0x0d: "momentaryUnwantedNoise",
  0x0e: "sustainedNoise",
  0x0f: "sustainedNoiseEnd",
  0x10: "introEnd",
  0x11: "mainPartEnd",
  0x12: "verseEnd",
  0x13: "refrainEnd",
  0x14: "themeEnd",
  0x15: "profanity",
  0x16: "profanityEnd",
  0xfd: "audioEnd",
  0xfe: "audioFileEnds",
};

const ETCO_EVENT_CODES = new Map<EtcoEventType, number>(
  Object.entries(ETCO_EVENTS).map(
    ([code, type]) => [type, Number(code)] as const,
  ),
);

/** SYLT/ETCO times are unsigned integers on the wire: round and clamp. */
function wireTimeMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(4_294_967_295, Math.max(0, Math.round(value)));
}

/** Map a raw SYLT frame onto the public shape. */
export function toPublicSynchronizedLyrics(
  raw: RawSynchronizedLyrics,
): SynchronizedLyrics {
  const type = SYLT_TYPES[raw.type];
  const timestampFormat =
    raw.timestampFormat === 1
      ? ("mpegFrames" as const)
      : raw.timestampFormat === 2
        ? ("ms" as const)
        : undefined;
  return {
    language: raw.language,
    ...(typeof raw.description === "string" && raw.description !== ""
      ? { description: raw.description }
      : {}),
    ...(type !== undefined ? { type } : {}),
    ...(timestampFormat !== undefined ? { timestampFormat } : {}),
    lines: raw.lines.map((line) => ({
      timeMs: line.timeMs,
      text: line.text,
    })),
  };
}

/** Map a public SYLT frame onto the wire shape. */
export function toRawSynchronizedLyrics(
  entry: SynchronizedLyrics,
): RawSynchronizedLyrics {
  return {
    language: entry.language,
    description: entry.description ?? "",
    type: entry.type === undefined ? 0 : (SYLT_TYPE_CODES.get(entry.type) ?? 0),
    timestampFormat: entry.timestampFormat === "mpegFrames" ? 1 : 2,
    lines: entry.lines.map((line) => ({
      timeMs: wireTimeMs(line.timeMs),
      text: line.text,
    })),
  };
}

/** Map a raw ETCO frame onto the public shape. */
export function toPublicEventTimingCodes(
  raw: RawEventTimingCodes,
): EventTimingCodes {
  const timestampFormat =
    raw.timestampFormat === 1
      ? ("mpegFrames" as const)
      : raw.timestampFormat === 2
        ? ("ms" as const)
        : undefined;
  return {
    ...(timestampFormat !== undefined ? { timestampFormat } : {}),
    events: raw.events.map((event) => ({
      timeMs: event.timeMs,
      type: ETCO_EVENTS[event.type] ?? event.type,
    })),
  };
}

/** Map a public ETCO frame onto the wire shape. */
export function toRawEventTimingCodes(
  codes: EventTimingCodes,
): RawEventTimingCodes {
  return {
    timestampFormat: codes.timestampFormat === "mpegFrames" ? 1 : 2,
    events: codes.events.map((event) => ({
      timeMs: wireTimeMs(event.timeMs),
      type:
        typeof event.type === "number"
          ? event.type
          : (ETCO_EVENT_CODES.get(event.type) ?? 0),
    })),
  };
}
