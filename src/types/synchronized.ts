/**
 * @fileoverview Typed ID3v2 synchronized frames: SYLT and ETCO.
 *
 * Both frames exist only in ID3v2 tags (MP3/ADTS AAC). Unlike unsynchronized
 * lyrics (USLT), TagLib does not map them onto the text PropertyMap, so they
 * have dedicated accessors. Unmodeled payloads remain reachable through
 * `AudioFile.getId3v2Frames`.
 */

/** Timestamp unit for SYLT lines and ETCO events. */
export type SynchronizedTimestampFormat = "ms" | "mpegFrames";

/** SYLT content types (ID3v2 `SynchronizedLyricsFrame::Type`). */
export type SyltType =
  | "other"
  | "lyrics"
  | "textTranscription"
  | "movement"
  | "events"
  | "chord"
  | "trivia"
  | "webpageUrls"
  | "imageUrls";

/** One timed line of synchronized lyrics. */
export interface SynchronizedLyricsLine {
  /**
   * Line start, in the frame's timestamp unit. Rounded to the nearest integer
   * and clamped to 0 on write.
   */
  timeMs: number;
  /** Line text. */
  text: string;
}

/**
 * One SYLT frame. A tag can carry several (different language, description, or
 * content type); order is preserved.
 */
export interface SynchronizedLyrics {
  /** ISO-639-2 language code, e.g. `"eng"`. */
  language: string;
  /** Frame description; omitted when empty. */
  description?: string;
  /**
   * Content type. TagLib normalizes unrecognized content-type bytes to
   * `"other"`, so file-derived frames always carry a name.
   */
  type?: SyltType;
  /**
   * Timestamp unit; omitted when the frame declares an unknown format. Writes
   * default to `"ms"` when absent.
   */
  timestampFormat?: SynchronizedTimestampFormat;
  /** Timed lines, in file order. */
  lines: SynchronizedLyricsLine[];
}

/**
 * Predefined ETCO event types (ID3v2 `EventTimingCodesFrame::EventType`).
 * Values outside this set — including the `0xE0`–`0xEF` user range — read back
 * as their numeric code.
 */
export type EtcoEventType =
  | "padding"
  | "endOfInitialSilence"
  | "introStart"
  | "mainPartStart"
  | "outroStart"
  | "outroEnd"
  | "verseStart"
  | "refrainStart"
  | "interludeStart"
  | "themeStart"
  | "variationStart"
  | "keyChange"
  | "timeChange"
  | "momentaryUnwantedNoise"
  | "sustainedNoise"
  | "sustainedNoiseEnd"
  | "introEnd"
  | "mainPartEnd"
  | "verseEnd"
  | "refrainEnd"
  | "themeEnd"
  | "profanity"
  | "profanityEnd"
  | "audioEnd"
  | "audioFileEnds";

/** One timed ETCO event. */
export interface EventTimingCode {
  /**
   * Event time, in the frame's timestamp unit. Rounded to the nearest integer
   * and clamped to 0 on write.
   */
  timeMs: number;
  /** Predefined name, or the numeric code for custom/unknown events. */
  type: EtcoEventType | number;
}

/** The tag's ETCO frame (at most one per ID3v2 tag). */
export interface EventTimingCodes {
  /**
   * Timestamp unit; omitted when the frame declares an unknown format. Writes
   * default to `"ms"` when absent.
   */
  timestampFormat?: SynchronizedTimestampFormat;
  /** Timed events, in file order. */
  events: EventTimingCode[];
}
