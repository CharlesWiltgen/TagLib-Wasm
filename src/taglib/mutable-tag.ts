/**
 * Mutable tag interface for the Full API's direct C++ binding.
 *
 * Reads and writes forward to TagLib's `Tag` accessors on the live file
 * object. A multi-value field reads through TagLib's scalar getter (which
 * joins values with " / "); the property map (`properties()` / `getProperty()`)
 * is the array view and the way to write a multi-value list. This is the
 * interface returned by `AudioFile.tag()` in the Full API. Setters are
 * chainable.
 *
 * The Simple API's `Tag` type is different: it wraps values in `string[]` arrays
 * for multi-value support (e.g. multiple artists). Use `readTags()` from
 * `taglib-wasm/simple` for the array-based interface.
 *
 * @example
 * ```typescript
 * const file = await taglib.open("song.mp3");
 * const tag = file.tag();
 *
 * // Read metadata (single strings)
 * console.log(tag.title); // "My Song"
 *
 * // Write metadata (chainable)
 * tag.setTitle("New Title").setArtist("New Artist");
 * file.save();
 * ```
 */
export interface MutableTag {
  /** Track title (undefined when absent) */
  readonly title: string | undefined;
  /** Artist name (undefined when absent) */
  readonly artist: string | undefined;
  /** Album name (undefined when absent) */
  readonly album: string | undefined;
  /** Comment (undefined when absent) */
  readonly comment: string | undefined;
  /** Genre (undefined when absent) */
  readonly genre: string | undefined;
  /** Year (undefined when absent) */
  readonly year: number | undefined;
  /** Full release date, e.g. "1975-10-31" or "1975". Lossless companion to {@link year}. */
  readonly date: string | undefined;
  /** Track number (undefined when absent) */
  readonly track: number | undefined;
  /** Set the track title */
  setTitle(value: string): MutableTag;
  /** Set the artist name */
  setArtist(value: string): MutableTag;
  /** Set the album name */
  setAlbum(value: string): MutableTag;
  /** Set the comment */
  setComment(value: string): MutableTag;
  /** Set the genre */
  setGenre(value: string): MutableTag;
  /** Set the release year */
  setYear(value: number): MutableTag;
  /**
   * Set the full release date at ISO precision (e.g. "1975-10-31") through the
   * DATE property. `setDate("")` clears the DATE property (and the year it
   * implies).
   */
  setDate(value: string): MutableTag;
  /**
   * Set the track number. Pass `total` to write an explicit `"n/total"` pair
   * through the TRACKNUMBER property; omit it to call TagLib's
   * `Tag::setTrack`, which writes the bare number and clears any stated
   * denominator. A non-positive `total` writes the bare number; a non-positive
   * `value` clears the field.
   */
  setTrack(value: number, total?: number): MutableTag;
}
