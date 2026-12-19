/**
 * Save-time tag controls (currently MP3/ID3 only).
 *
 * `id3v2Version` chooses the ID3v2 version written for MP3 files; `id3v1`
 * chooses what happens to the legacy ID3v1 block. Both are ignored for formats
 * that do not carry those tag types.
 */

/** Wire codes for the `id3v1` save mode; mirrored in the C++ write shims. */
export const ID3V1_SAVE_MODES = {
  write: 0,
  keep: 1,
  remove: 2,
} as const;

export type Id3v1SaveMode = keyof typeof ID3V1_SAVE_MODES;

export interface SaveOptions {
  /**
   * ID3v2 version written for MP3 files. Default `4`.
   *
   * v2.3 output uses that version's frames: TDRC becomes TYER+TDAT+TIME, TDOR
   * TORY, TIPL/TMCL IPLS, and UTF-8 text UTF-16. Text they cannot hold (the
   * date "1986-03", a mood) is kept in a TXXX frame and reads back as before;
   * v2.4-only frames that are not text are dropped.
   */
  readonly id3v2Version?: 3 | 4;

  /**
   * ID3v1 handling for MP3 files. Default `"write"`.
   *
   * - `"write"`: TagLib fills missing fields in both directions without
   *   overwriting existing non-empty values (so conflicting values can remain
   *   different)
   * - `"keep"`: do not write ID3v1; the on-disk block stays untouched, and
   *   only ID3v1's values fill missing ID3v2 fields
   * - `"remove"`: delete the ID3v1 block; what only it holds moves to ID3v2
   *
   * A value TagLib reads as missing but that is present, such as a TRCK of
   * "A1", is never overwritten or removed by this filling (see
   * docs/concepts/taglib-foot-guns.md).
   */
  readonly id3v1?: Id3v1SaveMode;
}
