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
   * v2.3 output is intentionally lossy: TagLib converts TDRC to
   * TYER+TDAT+TIME, TDOR to TORY, TIPL/TMCL to IPLS, drops v2.4-only frames
   * and coerces UTF-8 text to UTF-16.
   */
  readonly id3v2Version?: 3 | 4;

  /**
   * ID3v1 handling for MP3 files. Default `"write"`.
   *
   * - `"write"`: sync ID3v1 from ID3v2 (the historical default)
   * - `"keep"`: do not write ID3v1; the on-disk block stays untouched
   * - `"remove"`: delete the ID3v1 block
   */
  readonly id3v1?: Id3v1SaveMode;
}

/**
 * Write-time pseudo-tags for the WASI snapshot. Only fields the caller set are
 * emitted, so an empty options object behaves exactly like no options.
 */
export function id3SaveDirectives(
  options: SaveOptions,
): Record<string, number> {
  const directives: Record<string, number> = {};
  if (options.id3v2Version !== undefined) {
    directives._id3v2Version = options.id3v2Version === 3 ? 3 : 4;
  }
  if (options.id3v1 !== undefined) {
    directives._id3v1Mode = ID3V1_SAVE_MODES[options.id3v1];
  }
  return directives;
}
