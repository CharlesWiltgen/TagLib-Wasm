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

/** The wire code without an `id3v1` option: update the tag that is there. */
export const ID3V1_UPDATE = 3;

export type Id3v1SaveMode = keyof typeof ID3V1_SAVE_MODES;

export interface SaveOptions {
  /**
   * ID3v2 version written for MP3 files. An edit writes `4`, the recommended
   * version, unless `3` is asked for. Without an edit, a save keeps the file as
   * it is, unless this is given.
   *
   * v2.3 output uses that version's frames: TDRC becomes TYER+TDAT+TIME, TDOR
   * TORY, TIPL/TMCL IPLS, and UTF-8 text UTF-16. Text they cannot hold (the
   * date "1986-03", a mood) is kept in a TXXX frame and reads back as before;
   * v2.4-only frames that are not text are dropped.
   */
  readonly id3v2Version?: 3 | 4;

  /**
   * ID3v1 handling for MP3 files. Without it, an edit updates the ID3v1 tag of a
   * file that has one, and none is made.
   *
   * - `"write"`: write an ID3v1 tag, made from ID3v2 where the file has none; a
   *   field ID3v1 already has stays
   * - `"keep"`: leave the ID3v1 tag as it is on disk
   * - `"remove"`: delete the ID3v1 tag; what only it holds moves to ID3v2
   */
  readonly id3v1?: Id3v1SaveMode;
}
