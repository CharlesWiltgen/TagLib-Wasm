# Extended Metadata with PropertyMap API

`taglib-wasm` provides a **PropertyMap API** for handling extended metadata
fields beyond the basic tags (title, artist, album, etc.). This allows you to
access format-specific fields and custom metadata.

## 🎯 The PropertyMap API

The PropertyMap API provides a unified interface for reading and writing
extended metadata:

```typescript
// Read all properties (keys are camelCase)
const properties = file.properties();
console.log(properties); // { albumArtist: ["Various Artists"], bpm: ["120"], ... }

// Get a specific property
const acoustidId = file.getProperty("ACOUSTID_ID")?.[0];

// Set a property
file.setProperty("ACOUSTID_FINGERPRINT", fingerprint);

// Set multiple properties at once
file.setProperties({
  ALBUMARTIST: ["Various Artists"],
  COMPOSER: ["Composer Name"],
  BPM: ["120"],
});
```

### Using the PROPERTIES Constant for Type-Safe Access

The library provides a comprehensive `PROPERTIES` constant with metadata for all
known properties:

```typescript
import { PROPERTIES, PropertyKey } from "taglib-wasm";

// Access property metadata (keys are camelCase; `.key` is the ALL_CAPS wire name)
const titleProp = PROPERTIES.title;
console.log(titleProp.description); // "The title of the track"
console.log(titleProp.type); // "string"
console.log(titleProp.supportedFormats); // ["ID3v2", "MP4", "Vorbis", "WAV"]

// Use for type-safe property access
const title = file.getProperty(PROPERTIES.title.key)?.[0];
const trackNumber = file.getProperty(PROPERTIES.trackNumber.key)?.[0];

// Iterate through all known properties
Object.values(PROPERTIES).forEach((prop) => {
  const value = file.getProperty(prop.key)?.[0];
  if (value !== undefined) {
    console.log(`${prop.key}: ${value} (${prop.description})`);
  }
});
```

## 📝 Important Notes

- Property keys use camelCase (e.g., "albumArtist", "replayGainTrackGain");
  `getProperty`/`setProperty`/`setProperties` also accept the ALL_CAPS TagLib
  wire names (e.g., "ALBUMARTIST")
- Property values in `setProperties()` are arrays of strings, or a string for a
  single value; anything else throws `MetadataError`. A typed
  boolean passed to `setProperty()` (for example `compilation`) is converted to
  the canonical `"1"`/`"0"` wire string before dispatch on both backends
- The `PROPERTIES` constant from `taglib-wasm` provides:
  - Type-safe property keys
  - Rich metadata including descriptions and supported formats
  - Format-specific mappings (ID3v2 frames, Vorbis comments, MP4 atoms)
- Use utility functions for property discovery:
  - `isValidProperty(key)` - Check if a property key is valid
  - `getAllPropertyKeys()` - Get all available property keys
  - `getPropertiesByFormat(format)` - Get properties supported by a format
- For MP4-specific metadata, use the `setMP4Item()` method
- **Text surface, not a byte view.** `properties()` reports TagLib's decoded
  `PropertyMap` strings: plain text fields such as `trackNumber` `"03"` or
  `"3/12"` round-trip where the container stores text, while MP4 `trkn` is a
  binary int pair and normalizes `"03"` to `"3"`. A save
  keeps the bytes of untouched fields in ID3v2.4 and M4A tags; an older ID3v2 tag is
  written anew as 2.4, with the same contents.
  `setProperties()` changes only the fields it names, on every format, and leaves the
  others as they are, including MP4 typed or binary freeform atoms
  such as an integer `BARCODE`.
- **Every value is text, and none is empty.** `properties()` returns every
  property that has a text value, and `getProperty()` always agrees with it. A
  yes or no reads as `"1"` or `"0"` (an iTunes podcast flag is `"1"`), and a genre
  number that has no name as the number (`"200"`), unless another tag of the file
  has a genre with a name. A field that is empty, encrypted or not text doesn't
  appear. For MP3, use `getId3v2Frames()` to find it; for MP4,
  `getMP4FreeformItems()`. Pictures, ratings, lyrics and chapters have calls of
  their own.
- **Writing back what you read changes nothing.** Read a file, change one field
  and write the whole map back: only that field is edited. This matters because a
  file can store a field more than once, such as a FLAC title beside an ID3v2
  title that differs. `properties()` shows one of them, and the other is kept
  until you write a _different_ value, which then replaces both. Every other
  getter with a setter treats an unchanged value the same way, in every format:
  `readTags()` with `applyTags()` or `writeTagsBatch()`, `tag()`, pictures,
  ratings, lyrics, chapters. An empty list is a removal: `setRatings([])` also deletes
  a rating that cannot be read as a number. To
  keep only the value you already see, remove the field first and then write it.
- **Removing a tag loses no value you were shown.** What only that tag holds moves
  to the format's own tag first, with `stripId3Tags()` on a FLAC and with
  `save({ id3v1: "remove" })` on an MP3. To drop a value along with the tag, remove
  the field first.
- **Empty removes.** `setProperties({ key: [] })`, `{ key: "" }`, `{ key: [""] }`,
  `setProperty(key, "")` and `removeProperty(key)` all remove the property. An
  empty string in a list with other values is left out. A read never returns an
  empty value, so a map read from one file can be written to another without
  clearing anything there.
- **A combined pair is not split.** For a `trackNumber` of `"3/12"`,
  `properties()` reports the pair and does **not** synthesise a separate
  `totalTracks`. The typed surfaces do the narrowing instead — `readTags()`
  answers `trackNumber: "3/12"`, `track: 3` and `totalTracks: 12`, and
  `tag().track` answers `3`. Both backends behave identically here.
- **A track or disc number and its total are one pair on every write
  surface.** A bare number keeps the file's total (`"5"` over `"3/12"` is
  `"5/12"`). `"n/t"` is one value: when either half is new, every tag that
  holds a number gets both, also where another tag had a different total. A
  `totalTracks`/`totalDiscs` write
  replaces the denominator, and removing the total drops it. ID3v2 and MP4
  store the total inside `TRCK`/`TPOS` and `trkn`/`disk` (a total with no
  number is `"0/t"`, and an alias spelling such as `TOTALTRACKS` is folded
  too); Vorbis comments and APEv2 keep a separate
  `TRACKTOTAL`/`DISCTOTAL` and update any slash-form number to match; a pair
  written as `"n/t"` there replaces a different separate total. When one edit states a
  pair and a different total (as a `readTags()` result with one field changed
  does), the one that differs from the file wins, the total if both do. See
  [TagLib foot-guns](../concepts/taglib-foot-guns.md#track-and-disc-totals-a-number-edit-drops-the-total).
- **MP4 freeform atom casing is exact-atom specific.** PropertyMap writes use
  TagLib's canonical upper-cased freeform mapping (for example
  `appleSoundCheck` writes `----:com.apple.iTunes:ITUNNORM`). Because TagLib
  uppercases PropertyMap keys, a property write cannot rename, replace or
  remove a pre-existing mixed-case twin such as `iTunNORM`: the uppercase atom
  is written or removed while the mixed-case original survives, and may win
  the next `properties()`/`getProperty()` read. When a specific atom name or
  casing must be preserved, replaced or removed, use `setMP4Item()` /
  `removeMP4Item()` or `setMP4FreeformItems()`, which address the exact
  `mean`/`name` atom.
- **Foreign freeform atoms live outside the PropertyMap.** An atom whose
  `mean` is not `com.apple.iTunes` (e.g. `----:com.acme.tool:MyTag`) is not
  exposed by `properties()` and cannot be addressed through `setProperties()`;
  read and write it through `setMP4Item()` / `setMP4FreeformItems()`, and it
  saves under its own `mean` and exact name on both backends.
- See [Tag Constants](./tag-constants.md) for the complete PROPERTIES reference

## 📋 Format-Specific Storage Reference

### AcoustID Fields

| Field           | MP3 (ID3v2)                                             | FLAC/OGG (Vorbis)      | MP4/M4A (Atoms)                              |
| --------------- | ------------------------------------------------------- | ---------------------- | -------------------------------------------- |
| **Fingerprint** | `TXXX` frame with description: `"ACOUSTID FINGERPRINT"` | `ACOUSTID_FINGERPRINT` | `----:com.apple.iTunes:ACOUSTID_FINGERPRINT` |
| **AcoustID**    | `TXXX` frame with description: `"ACOUSTID ID"`          | `ACOUSTID_ID`          | `----:com.apple.iTunes:ACOUSTID_ID`          |

TagLib's MP4 item factory does not explicitly map these AcoustID property
keys, so ordinary PropertyMap writes use its uppercase-key freeform fallback
shown above. When a mixed-case atom name such as
`----:com.apple.iTunes:Acoustid Fingerprint` is required, use `setMP4Item()`
or `setMP4FreeformItems()`.

### MusicBrainz Fields

| Field                | MP3 (ID3v2)                                         | FLAC/OGG (Vorbis)            | MP4/M4A (Atoms)                                           |
| -------------------- | --------------------------------------------------- | ---------------------------- | --------------------------------------------------------- |
| **Track ID**         | `UFID` frame: `"http://musicbrainz.org"`            | `MUSICBRAINZ_TRACKID`        | `----:com.apple.iTunes:MusicBrainz Track Id`              |
| **Release ID**       | `TXXX` frame: `"MUSICBRAINZ ALBUM ID"`              | `MUSICBRAINZ_ALBUMID`        | `----:com.apple.iTunes:MusicBrainz Album Id`              |
| **Artist ID**        | `TXXX` frame: `"MUSICBRAINZ ARTIST ID"`             | `MUSICBRAINZ_ARTISTID`       | `----:com.apple.iTunes:MusicBrainz Artist Id`             |
| **Release Group ID** | `TXXX` frame: `"MUSICBRAINZ RELEASE GROUP ID"`      | `MUSICBRAINZ_RELEASEGROUPID` | `----:com.apple.iTunes:MusicBrainz Release Group Id`      |
| **Album Artist ID**  | `TXXX` frame: `"MUSICBRAINZ ALBUM ARTIST ID"`       | `MUSICBRAINZ_ALBUMARTISTID`  | `----:com.apple.iTunes:MusicBrainz Album Artist Id`       |
| **Work ID**          | `TXXX` frame: `"MUSICBRAINZ WORK ID"`               | `MUSICBRAINZ_WORKID`         | `----:com.apple.iTunes:MusicBrainz Work Id`               |
| **Release Track ID** | `TXXX` frame: `"MUSICBRAINZ RELEASE TRACK ID"`      | `MUSICBRAINZ_RELEASETRACKID` | `----:com.apple.iTunes:MusicBrainz Release Track Id`      |
| **Release Type**     | `TXXX` frame: `"MUSICBRAINZ ALBUM TYPE"`            | `RELEASETYPE`                | `----:com.apple.iTunes:MusicBrainz Album Type`            |
| **Release Status**   | `TXXX` frame: `"MUSICBRAINZ ALBUM STATUS"`          | `RELEASESTATUS`              | `----:com.apple.iTunes:MusicBrainz Album Status`          |
| **Release Country**  | `TXXX` frame: `"MUSICBRAINZ ALBUM RELEASE COUNTRY"` | `RELEASECOUNTRY`             | `----:com.apple.iTunes:MusicBrainz Album Release Country` |

The three release fields are typed on `ExtendedTag` (`releaseType`,
`releaseStatus`, `releaseCountry`); writing the camelCase name reaches the
canonical TagLib key and TagLib picks the container's storage. On APEv2 the
names are `MUSICBRAINZ_ALBUMTYPE`, `MUSICBRAINZ_ALBUMSTATUS` and
`RELEASECOUNTRY`; writing the MUSICBRAINZ_-prefixed APEv2 spellings on FLAC or
MP4 is a mistake — the write aliases normalize them to the canonical key, so
prefer the typed names and let TagLib translate.

### Extended Fields

| Field            | MP3 (ID3v2) | FLAC/OGG (Vorbis) | MP4/M4A (Atoms) |
| ---------------- | ----------- | ----------------- | --------------- |
| **Album Artist** | `TPE2`      | `ALBUMARTIST`     | `aART`          |
| **Composer**     | `TCOM`      | `COMPOSER`        | `©wrt`          |
| **BPM**          | `TBPM`      | `BPM`             | `tmpo`          |
| **Compilation**  | `TCMP`      | `COMPILATION`     | `cpil`          |

### Apple Fields

Both are freeform atoms on MP4. PropertyMap writes use TagLib's canonical
upper-cased freeform fallback; use the exact-atom API for Apple's exact casing.

| Field                | MP3 (ID3v2)                | FLAC/OGG (Vorbis) | MP4/M4A (PropertyMap atom)       |
| -------------------- | -------------------------- | ----------------- | -------------------------------- |
| **appleSoundCheck**  | `TXXX` frame: `"iTunNORM"` | `ITUNNORM`        | `----:com.apple.iTunes:ITUNNORM` |
| **appleGaplessInfo** | `TXXX` frame: `"iTunSMPB"` | `ITUNSMPB`        | `----:com.apple.iTunes:ITUNSMPB` |

`appleSoundCheck` carries Sound Check volume-normalization data;
`appleGaplessInfo` carries gapless-playback data (encoder delay and padding).
Use `setMP4Item("----:com.apple.iTunes:iTunNORM", ...)` (and `iTunSMPB`) when
another tool requires Apple's exact atom casing.

## 🚀 Usage Examples

### Basic AcoustID Handling

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
using file = await taglib.open(audioBuffer);

// Set AcoustID data (works for ANY format)
file.setProperty("acoustidFingerprint", "AQADtMmybfGO8NCNEESLnzHyXNOHeHnG...");
file.setProperty("acoustidId", "e7359e88-f1f7-41ed-b9f6-16e58e906997");

// Read AcoustID data (works for ANY format)
const fingerprint = file.getProperty("acoustidFingerprint")?.[0];
const acoustidId = file.getProperty("acoustidId")?.[0];

console.log("AcoustID:", acoustidId);
console.log("Fingerprint:", fingerprint);
```

### MusicBrainz Integration

```typescript
// Set MusicBrainz identifiers
file.setProperty("musicbrainzTrackId", "f4d1b6b8-8c1e-4d9a-9f2a-1234567890ab");
file.setProperty(
  "musicbrainzReleaseId",
  "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
);
file.setProperty("musicbrainzArtistId", "12345678-90ab-cdef-1234-567890abcdef");

// These are automatically stored in the correct format-specific location
```

### Bulk Extended Metadata

```typescript
// Set many extended fields at once (values are string arrays)
file.setProperties({
  acoustidFingerprint: ["AQADtMmybfGO8NCNEESLnzHyXNOHeHnG..."],
  acoustidId: ["e7359e88-f1f7-41ed-b9f6-16e58e906997"],
  musicbrainzTrackId: ["f4d1b6b8-8c1e-4d9a-9f2a-1234567890ab"],
  albumArtist: ["Album Artist"],
  composer: ["Composer Name"],
  bpm: ["120"],
  compilation: ["1"],
});

// Basic fields use the tag() setters
const tag = file.tag();
tag.setTitle("Song Title");
tag.setArtist("Artist Name");
tag.setAlbum("Album Name");

// Read all metadata back (camelCase keys)
const allProperties = file.properties();
console.log("All metadata:", allProperties);
```

## 🔧 Implementation Details

### Metadata Mapping System

Every entry in `PROPERTIES` carries a `mappings` object (`FieldMapping`) that
describes where the property is stored in each format:

```typescript
PROPERTIES.acoustidFingerprint.mappings;
// {
//   id3v2: { frame: "TXXX", description: "ACOUSTID FINGERPRINT" },
//   vorbis: "ACOUSTID_FINGERPRINT",
//   mp4: "----:com.apple.iTunes:Acoustid Fingerprint",
// }
```

`mappings` is descriptive metadata. Reads and writes go through the property
key (`PROPERTIES.<key>.key`) and TagLib's `PropertyMap` translation; the
strings above are not a separate write path.

### Format Detection

The library automatically detects the audio format and uses the appropriate
storage method:

1. **Format Detection**: Determine if file is MP3, FLAC, OGG, MP4, etc.
2. **Mapping Lookup**: Find the correct field mapping for that format
3. **Storage**: Use format-specific TagLib methods to store the data

### TagLib PropertyMap Integration

Advanced metadata uses TagLib's `PropertyMap` system for format-agnostic field
access:

```cpp
// C++ implementation (conceptual)
TagLib::PropertyMap propertyMap = file->properties();
propertyMap["ACOUSTID_FINGERPRINT"] = TagLib::StringList(fingerprint);
file->setProperties(propertyMap);
```

## 🎯 Benefits

### For Developers

- **Single API**: One method call works for all formats
- **No Format Knowledge**: Don't need to know ID3 frame names, Vorbis fields,
  etc.
- **Consistent Behavior**: Same API regardless of audio format
- **Type Safety**: Full TypeScript support with auto-completion

### For Applications

- **Professional Metadata**: Proper storage following format conventions
- **MusicBrainz Compatible**: Follows MusicBrainz Picard conventions
- **AcoustID Ready**: Built-in support for audio fingerprinting
- **Future Proof**: Easy to add new advanced fields

## 📚 References

- [MusicBrainz Picard Tag Mappings](https://picard.musicbrainz.org/docs/mappings/)
- [ID3v2.4 Specification](https://id3.org/id3v2.4.0-frames)
- [Vorbis Comment Specification](https://xiph.org/vorbis/doc/v-comment.html)
- [MP4 Metadata Specification](https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/Metadata/Metadata.html)
- [AcoustID Documentation](https://acoustid.org/webservice)

---

This automatic tag mapping system represents **professional-grade audio metadata
handling** that works seamlessly across all major audio formats. The
format-agnostic approach eliminates the complexity of dealing with different
metadata systems while ensuring proper, standards-compliant storage.

### Reading Without the Narrowing Filter

The `PropertyMap` index signature must admit `undefined`, so a bare read is
`string[] | undefined` even for known keys. The accessor helpers remove the
filter at call sites that opt in (taglib-lk8u):

```typescript
import { propertyValue, propertyValues } from "taglib-wasm";

const values = propertyValues(props, "title"); // string[] — [] when absent
const first = propertyValue(props, "title"); // string | undefined
```
