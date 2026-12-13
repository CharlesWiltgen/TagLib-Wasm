/**
 * Mutable tag interface for the Full API's direct C++ binding.
 *
 * Returns single strings. A multi-value field reads as the FIRST value of its
 * property map entry, the same scalar view on both backends; the property map
 * (`properties()` / `getProperty()`) is the array view and the way to write a
 * one-element list deliberately. This is the interface returned by
 * `AudioFile.tag()` in the Full API. Setters are chainable.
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
  /**
   * Track number: the leading integer of the first number value, or `0` when
   * the number is absent, cleared, or not numeric. It never joins a total;
   * use `AudioFile.getProperty()` for the raw text (including a `"/total"`
   * suffix).
   */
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
   * Set the full release date at ISO precision (e.g. "1975-10-31"); `year` resyncs to the
   * leading year. `setDate("")` clears the date AND year together.
   */
  setDate(value: string): MutableTag;
  /**
   * Set the track number as a component. `value > 0` sets the number; `total`
   * supplied as a positive number sets the total, and a non-positive `total`
   * clears it (keeping the number). Omitting `total` keeps a denominator the
   * tag already states where the format folds the pair or stores it on the
   * number frame; a conflicting denominator is rejected by `save()` with
   * `MetadataError` (`details.code === "AMBIGUOUS_VALUE"`). A non-positive
   * `value` clears the number **and** the total.
   *
   * There is no typed disc setter: write `DISCNUMBER`/`DISCTOTAL` through
   * `setProperties()`, or set `TagInput.discNumber` in the Simple API.
   */
  setTrack(value: number, total?: number): MutableTag;
}
