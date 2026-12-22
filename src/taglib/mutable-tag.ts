/**
 * Mutable tag interface for the Full API: TagLib's `Tag` fields (title,
 * artist, album, comment, genre, year, track) as single values.
 *
 * It is a view of the property map. Each getter reads `properties()`; a field
 * holding several values reads as one string joined with `" / "`, the
 * separator TagLib's own `Tag::joinTagValues()` uses (TagLib's MP4 getters
 * alone use `", "`; TagLib-Wasm keeps TagLib's general convention for every
 * format, so the same values read the same way in any container). The
 * separator is only part of this string: values are never stored joined, and
 * `properties()` / `getProperty()` return them as an array. Each setter is a
 * one-field `setProperties()` edit, so it updates every copy of the field the
 * file holds. Writing back what a field reads changes nothing: a read that
 * joined values or narrowed a date or track is not written over the stored
 * value. This is the interface returned by `AudioFile.tag()`. Setters are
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
  /** Year: the first four digits of the date ("19751031" is 1975); 0 when it has none ("199?") */
  readonly year: number;
  /** Full release date, e.g. "1975-10-31" or "1975", falling back to a legacy `YEAR` (`undefined` when absent). Lossless companion to {@link year}. */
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
  /**
   * Set the release year as the DATE property; 0 clears it. Like `setDate`,
   * it also removes a legacy `YEAR` copy of the date (a Vorbis `YEAR` field,
   * an ID3v2 `TXXX:YEAR`, an MP4 freeform or WMA `YEAR` attribute).
   */
  setYear(value: number): MutableTag;
  /**
   * Set the full release date at ISO precision (e.g. "1975-10-31") as the
   * DATE property. `setDate("")` clears it. Like `setYear`, it also removes a
   * legacy `YEAR` copy of the date.
   */
  setDate(value: string): MutableTag;
  /**
   * Set the track number as the TRACKNUMBER property: `"n/total"` with a
   * positive `total`; without one the file's total is kept, and a `total` of
   * 0 removes it. A `value` of 0 clears the track (unless the track already
   * reads 0, as an unparseable "A1" does: writing back a read changes
   * nothing; `removeProperty("TRACKNUMBER")` clears it). It also
   * removes a legacy `TRACKNUM` copy of the track (a Vorbis `TRACKNUM` field,
   * an ID3v2 `TXXX:TRACKNUM`, ...).
   */
  setTrack(value: number, total?: number): MutableTag;
}
