/**
 * Mutable tag interface for the Full API's direct C++ binding.
 *
 * Reads and writes forward to TagLib's `Tag` accessors on the live file
 * object. A multi-value field reads through TagLib's scalar getter, which joins
 * values with TagLib's format separator (`" / "` for generic/Xiph accessors,
 * `", "` for MP4); the property map (`properties()` / `getProperty()`) is the
 * array view and the way to write a multi-value list. Direct Tag setters
 * (`setTitle`, `setArtist`, `setAlbum`, `setComment`, `setGenre`, `setYear`,
 * and `setTrack(number)` without a total) call TagLib's native `Tag` setters;
 * `setDate` and a positive `setTrack(value, total)` write through the
 * PropertyMap (a non-positive track takes the scalar route). This
 * is the interface returned by `AudioFile.tag()` in the Full API. Setters are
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
  /** Track title (empty string when absent) */
  readonly title: string;
  /** Artist name (empty string when absent) */
  readonly artist: string;
  /** Album name (empty string when absent) */
  readonly album: string;
  /** Comment (empty string when absent) */
  readonly comment: string;
  /** Genre (empty string when absent) */
  readonly genre: string;
  /** Year (0 when absent) */
  readonly year: number;
  /** Full release date, e.g. "1975-10-31" or "1975" (`undefined` when absent). Lossless companion to {@link year}. */
  readonly date: string | undefined;
  /** Track number (0 when absent) */
  readonly track: number;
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
   * Set the track number. Pass `total` with a positive `value` to write
   * through the TRACKNUMBER property: a positive total writes `"n/total"`, a
   * non-positive total writes the bare number; property writes retain a legacy
   * Xiph `TRACKNUM` field. Omit `total` to call TagLib's `Tag::setTrack`,
   * which writes the bare number and clears any stated denominator (on Xiph it
   * also removes legacy `TRACKNUM`). A non-positive `value` always takes the
   * scalar `Tag::setTrack` route (even when `total` is supplied), clearing the
   * field and any legacy Xiph `TRACKNUM`.
   */
  setTrack(value: number, total?: number): MutableTag;
}
