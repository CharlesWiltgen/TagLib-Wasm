/**
 * @fileoverview Chapter / cue-marker types.
 */

/**
 * A single chapter / cue marker.
 *
 * Read from ID3v2 `CHAP` frames (MP3 and ADTS/raw AAC), QuickTime chapter
 * tracks, or Nero `chpl` atoms (MP4). On write, MP3 and ADTS/raw AAC produce
 * ID3v2 CHAP frames; for MP4 the structure(s) written are chosen via
 * {@link SetChaptersOptions.mp4ChapterStyle}.
 */
export interface Chapter {
  /**
   * Chapter start, milliseconds from the start of the file. On write it is
   * rounded to the nearest integer millisecond, clamped to 0, and bounded by
   * the target container and requested MP4 chapter style: ID3v2 CHAP
   * (MP3/AAC) and MP4 QuickTime chapter tracks carry unsigned 32-bit
   * millisecond ticks (max 4,294,967,295; `"both"` uses this intersected
   * bound), while MP4 Nero `chpl` carries signed 64-bit 100-nanosecond units
   * (max 922,337,203,685,477 ms). Non-finite values (`NaN`, `Infinity`) are
   * rejected with `MetadataError`.
   */
  startTimeMs: number;
  /**
   * Chapter end, milliseconds. Explicit for ID3v2 CHAP frames; inferred for
   * MP4 chapters (the next chapter's start time, or the track duration for the
   * last chapter). `undefined` only when the duration cannot be determined.
   * On write it is rounded to the nearest integer millisecond, clamped to 0,
   * and bounded by the same format limits as `startTimeMs`; non-finite values
   * are rejected with `MetadataError`.
   * On a partially loaded handle, the last chapter of an MP3/AAC write must
   * provide `endTimeMs`: the duration cannot be inferred from the truncated
   * header+footer windows, and omitting it throws FileOperationError.
   */
  endTimeMs?: number;
  /** Chapter title. */
  title?: string;
  /**
   * ID3v2 CHAP element ID, which can be empty. `undefined` for MP4 chapters —
   * Nero and QuickTime chapters carry no element identifiers. On write, a
   * chapter with the ID of one in the file keeps what else that holds; one
   * without an ID is new.
   */
  id?: string;
  /** Which container structure this chapter was read from. */
  source?: "id3" | "nero" | "quicktime";
}

/** Options for {@link AudioFile.setChapters}. */
export interface SetChaptersOptions {
  /**
   * MP4 files only. Selects which chapter structure(s) to write (other
   * structures are removed, so the file ends up with exactly what is
   * requested). Without this option, chapters written back exactly as
   * `getChapters()` returned them change nothing, and any others are written as
   * `"quicktime"`:
   * - `"quicktime"`: a QuickTime chapter track — the standard
   *   mechanism, honored by Apple Books / Podcasts / iOS and most players.
   * - `"nero"`: a Nero `chpl` atom — read by ffmpeg / foobar2000 / MP4Box but
   *   ignored by Apple devices; hard limit of 255 chapters.
   * - `"both"`: both of the above. When there are more than 255 chapters the
   *   QuickTime track gets all of them and the Nero atom gets the first 255.
   *
   * Ignored for non-MP4 files (MP3 and ADTS/raw AAC always write ID3v2 CHAP
   * frames).
   */
  mp4ChapterStyle?: "quicktime" | "nero" | "both";
}
