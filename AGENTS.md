# TagLib-Wasm — AI Agent Reference

WebAssembly build of TagLib for reading/writing audio metadata in JS/TS.
Works in Node.js, Bun, Deno, browsers, and Cloudflare Workers.

Code written for 2.x: read [Migrating from 2.x to 3.0](docs/guide/migrating-to-3.md) first
and work through its checklist. The npm package has it at the same path.

## Install

```text
npm install taglib-wasm           # Node.js / Bun
import ... from "npm:taglib-wasm"  # Deno (npm specifier)
import ... from "jsr:@charlesw/taglib-wasm"  # Deno (JSR)
```

## Quick Start

```typescript
// Simplest: read tags
import { readTags } from "taglib-wasm/simple";
const tags = await readTags("song.mp3");
console.log(tags.artist?.[0], tags.title?.[0]);

// Simplest: write tags
import { applyTagsToFile } from "taglib-wasm/simple";
await applyTagsToFile("song.mp3", { title: "New Title", artist: "New Artist" });
```

## Three APIs

| API        | Import                      | Memory                       | Best for                                          |
| ---------- | --------------------------- | ---------------------------- | ------------------------------------------------- |
| **Simple** | `taglib-wasm/simple`        | Automatic                    | One-off reads/writes, batch processing, cover art |
| **Full**   | `taglib-wasm`               | Manual (`using`/`dispose()`) | Complex operations, PropertyMap, ratings          |
| **Folder** | `taglib-wasm` (main export) | Automatic                    | Library scanning, duplicates, bulk updates        |

### Choosing an API

- **One file?** → Simple API: `readTags()`, `applyTagsToFile()`
- **Many files?** → Simple API: `readTagsBatch(files, { concurrency: 8 })`
- **Scan directory?** → Folder API: `scanFolder("/music", { recursive: true })`
- **PropertyMap / MusicBrainz / ReplayGain?** → Full API
- **Cover art?** → Simple API: `readCoverArt()`, `applyCoverArt()`
- **A stable fingerprint of the audio (survives tag edits, with one FLAC
  boundary)?** → Simple API: `readMediaChecksum()`
- **Ratings?** → Full API: `audioFile.getRating()`, `audioFile.setRating(0.8)`
- **Chapters?** → Full API: `audioFile.getChapters()`, `audioFile.setChapters([...])` (MP3 + MP4)
- **Synchronized lyrics / event timing (SYLT/ETCO)?** → Full API: `audioFile.getSynchronizedLyrics()` / `setSynchronizedLyrics(...)` and `getEventTimingCodes()` / `setEventTimingCodes(...)` (MP3/AAC)
- **Broadcast metadata (BWF `bext`/iXML)?** → Full API: `audioFile.getBext()` / `setBext(...)` / `getIxml()` / `setIxml(...)` (WAV + FLAC)
- **Raw/vendor ID3v2 frames (RGAD, NCON, custom TXXX, …)?** → Full API: `audioFile.getId3v2Frames(id)` / `setId3v2Frames(id, data)` / `removeId3v2Frames(id)` (MP3, ADTS AAC, FLAC, WAV, AIFF, DSF, DSDIFF, TrueAudio)
- **MP4 freeform atoms (typed or binary)?** → Full API: `audioFile.getMP4FreeformItems()` / `setMP4FreeformItems(items)` (MP4 only)

## Simple API Reference

```typescript
import {
  applyCoverArt,
  applyTags,
  applyTagsToFile,
  editTagsBatch,
  readCoverArt,
  readMediaChecksum,
  readMetadataBatch,
  readProperties,
  readPropertiesBatch,
  readTags,
  readTagsBatch,
  writeTagsBatch,
} from "taglib-wasm/simple";

// Read
const tags = await readTags("song.mp3"); // { title?: string[], artist?: string[], ... }
const props = await readProperties("song.mp3"); // { duration, bitrate, sampleRate, channels, codec, isLossless }
const cover = await readCoverArt("song.mp3"); // Uint8Array | undefined

// Media checksum: the encoded media payload's SHA-256 — the bytes that ARE the
// audio, not the tags around them, so it survives a tag edit (both backends),
// except in one documented case — see below.
const sum = await readMediaChecksum("song.mp3");
// { algorithm: "sha256", hex, bytesHashed, source: "audio-payload" | "file" }
// source: "audio-payload" is the strong guarantee: editing a tag leaves `hex`
// unchanged — with one boundary: an ID3v2 tag appended after a FLAC's audio is
// inside its payload, so editing THAT tag moves `hex`. A format whose payload
// cannot be delimited answers the WHOLE FILE with source: "file", where a tag
// edit does move the hash. basis: "pcm" asks FLAC for its STREAMINFO MD5
// instead ({ algorithm: "md5", source: "flac-streaminfo-md5" }) and throws
// UNSUPPORTED_OPERATION off FLAC. Per-format shape table (which files get
// which source, incl. the MP3 re-mux caveat and the 64 KiB scan bound):
// docs/api/index.md § "Which container shapes get which `source`".
const pcm = await readMediaChecksum("song.flac", { basis: "pcm" });

// The checksum types, from "taglib-wasm/simple" or "taglib-wasm" as a type-only
// import: MediaChecksum (the discriminated result union), MediaChecksumOptions
// ({ basis?: "encoded" | "pcm" }), ChecksumSource (MediaChecksum["source"]) and
// ChecksumAlgorithm (MediaChecksum["algorithm"]) — so a consumer can hold the
// literals without restating them.

// Write
await applyTagsToFile("song.mp3", { title: "New" }); // Writes to disk
const { bytes } = await applyTags("song.mp3", { title: "New" }); // The modified file
// Both also resolve notStored: the fields that were not stored in full, by
// your names (["artist"] for a MOD file, ["ALBUM"] for a name that is no field),
// [] when all is stored. A third argument
// { strict: true } throws PROPERTY_NOT_STORED instead and writes nothing. So do
// updateFile(), copyWithTags() and AudioFile.setProperties(); writeTagsBatch() reports
// data.notStored per file, and with strict that file's item is the error.
// All of them also give leftOut: fields about the audio of another file, such as
// appleGaplessInfo, that a copy must not bring. That is no failure, and never throws.
const buf2 = await applyCoverArt("song.mp3", imgData, "image/jpeg");

// Batch: concurrency, progress, one result per file
const results = await readTagsBatch(files, { concurrency: 8 });
const metadata = await readMetadataBatch(files, { concurrency: 8 });
// Batch writes: same BatchOptions contract (concurrency, continueOnError,
// onProgress, signal). Per-file ok/error items in input order; onProgress runs
// in completion order. Each file is changed where it is, as by saveToFile();
// abort is honored between files, never mid-save. WriteTagUpdate = { path, tags?, properties? }
// — `tags` is the typed merge; `properties` is a raw WIRE-key map with the
// SAME shape and rule as the Full API's setProperties (empty array removes
// the key; no empty-string carrier). Both apply in ONE save. Entries for
// one file, however it is spelled, apply in input order, each on top of the one
// before, also when concurrency > 1; a change by another program in between
// makes the next entry fail. An update that changes nothing leaves the file alone.
await writeTagsBatch([
  { path: "song.mp3", tags: { title: "New" } },
  {
    path: "song.flac",
    tags: { artist: ["A", "B"] },
    properties: { BARCODE: ["LC1234"], COMPILATION: [], PUBLISHER: [] },
  },
]);
// Mutator-callback variant (Full-API style per-file edits, auto-saved). The
// mutator receives (audioFile, path) — the path it was opened from, a
// per-invocation contract, so precomputed per-path plans need no order
// coupling; a one-argument mutator keeps working:
await editTagsBatch(["/music/a.mp3", "/music/b.mp3"], (file, path) => {
  file.tag().setTitle(plans.get(path)!.title);
});
// Extra wire keys outside the typed set: readTags/readTagsBatch/readMetadata/
// readMetadataBatch accept { includeProperties: ["CATALOGNUMBER", ...] } (WIRE
// keys); the per-item result carries them in `data.extraProperties` (or
// `data.tags.extraProperties` for metadata) — raw string[] under their exact
// wire names, absent keys omitted. Read-only: applyTags never writes it back.
// Results: { items: [{ status: "ok", path, data } | { status: "error", path, error }] }
```

### Simple API Tag Shape

`readTags()` returns `ExtendedTag` — a superset of `Tag` with additional fields.

```typescript
// Base Tag
interface Tag {
  title?: string[];
  artist?: string[];
  album?: string[];
  comment?: string[];
  genre?: string[];
  year?: number;
  track?: number; // Note: numbers, not arrays
}

// ExtendedTag adds (all optional):
//   albumArtist, composer, conductor, copyright, encodedBy, isrc, lyricist: string[]
//   label, subtitle, producer: string[]
//   originalArtist, originalAlbum, originalDate: string[]
//   titleSort, artistSort, albumSort, albumArtistSort, composerSort: string[]
//   musicbrainzTrackId, musicbrainzReleaseId, musicbrainzArtistId, musicbrainzReleaseGroupId: string[]
//   releaseType: string[]  — release type (album, single, EP, ...); multi-value;
//     stored per format (TXXX "MUSICBRAINZ ALBUM TYPE" / freeform / APEv2
//     MUSICBRAINZ_ALBUMTYPE / ASF "MusicBrainz/Album Type" / Vorbis+Matroska raw)
//   releaseCountry: string[]  — ISO 3166-1 release country (TXXX
//     "MUSICBRAINZ ALBUM RELEASE COUNTRY" / MP4 freeform / APEv2 raw / ASF /
//     WAV ICNT / Vorbis+Matroska raw)
//   releaseStatus: string[]  — release status (official, promotion, bootleg, ...);
//     stored per format (TXXX "MUSICBRAINZ ALBUM STATUS" / freeform / APEv2
//     MUSICBRAINZ_ALBUMSTATUS / ASF "MusicBrainz/Album Status" / Vorbis+Matroska raw)
//   acoustidFingerprint, acoustidId: string[]
//   replayGainTrackGain, replayGainTrackPeak: string[]
//   replayGainAlbumGain, replayGainAlbumPeak: string[]
//   r128TrackGain, r128AlbumGain: number  — EBU R128 loudness gain in dB
//     (RFC 7845); the wire value is a signed Q7.8 integer ("-573" =
//     -2.23828125 dB). readTags() converts int/256; a number you pass to
//     applyTags() is converted with round(dB*256) (lossless for values that
//     came from a file), a string[] passes the raw wire integer verbatim.
//   appleSoundCheck (iTunNORM): string[]  — in ID3v2 a COMM frame, where iTunes keeps it;
//     ten 8-digit hex numbers, each with a space in front, the first one too: without
//     that first space macOS doesn't read the value, so never trim it
//   trackNumber: string | string[]  — RAW track field ("03", "3/12"); counts more
//     than the numeric `track` on write, as `date` than `year` and `itunesAdvisory`
//     than `advisory` (a loser that says something else is in notStored; where only
//     one differs from the file, that one is written), and is what makes readTags -> applyTags
//     round-trip without destroying a "/total" suffix
//   discNumber, totalTracks, totalDiscs, bpm: number
//   compilation: boolean
//   lyrics: an array of objects
// Only read, never written by applyTags():
//   pictures, ratings, chapters  — write with setPictures(), setRatings(), setChapters()
//   appleGaplessInfo (iTunSMPB)  — write with setProperty()
//   bext, bextData, ixml, extraProperties
```

## Full API Reference

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize(); // Call once, reuse

// CRITICAL: Always use `using` for automatic cleanup (C++ objects aren't GC'd)
using audioFile = await taglib.open("song.mp3"); // Also accepts buffer, File, ArrayBuffer

// Read tags (properties, not methods)
const tag = audioFile.tag();
tag.title;
tag.artist;
tag.album;
tag.year;
tag.date; // Full release date (e.g. "1975-10-31"), the lossless companion to `year`. Same underlying tag at higher precision.
tag.track;
tag.genre;

// Write tags (setter methods, not property assignment; they chain)
tag.setTitle("New").setArtist("New").setAlbum("New");
tag.setYear(2024); // DATE "2024". Writing back what a field reads changes nothing:
// setYear(tag.year) keeps "1975-10-31", setTitle(tag.title) keeps every value.
tag.setDate("1975-10-31"); // `year` resyncs to the leading year. `setDate("")` clears both date and year.
tag.setTrack(5); // Keeps the file's track total: "3/12" becomes "5/12".
tag.setTrack(5, 11); // Explicit "5/11" pair; setTrack(5, 0) drops the total.
// Every setter is a property edit of its field (TITLE, ARTIST, ALBUM, COMMENT,
// GENRE, DATE, TRACKNUMBER), so it changes every copy of the field and nothing
// else. Year and track edits also remove the legacy YEAR / TRACKNUM copy.

// Audio properties (can be undefined — guard before dereferencing)
const props = audioFile.audioProperties();
if (!props) throw new Error("No audio properties");
props.duration;
props.bitrate;
props.sampleRate;
props.channels;
props.codec;
props.codecId; // raw MP4 sample-entry four-CC ("mp4a", "alac", …); MP4 only
props.containerFormat;
props.isLossless;
props.bitsPerSample;
props.bitrateMode; // "CBR" | "VBR" | "ABR" | undefined (MP3 only)
props.mpeg?.header; // "xing" | "info" | "vbri" (MP3/AAC; undefined without a header)
props.mpeg?.lame; // LameExtension: encoder, encoderDelay, encoderPadding, gains, CRCs
// LAME stream ReplayGain is separate from tag-level REPLAYGAIN_* properties.

// Save
audioFile.save(); // Returns true or throws; SAVE_REFUSED on a partial load (use saveToFile())
audioFile.save({ id3v2Version: 3, id3v1: "remove" }); // MP3-only
// A save writes only what was asked for: without an edit the file keeps its bytes.
// An MP3 edit writes ID3v2.4 and updates an ID3v1 tag that is there; none is made
// (id3v1: "write" asks for one). id3v2Version: 4 upgrades also without an edit.
// saveToFile(): changes the file where it is, so it keeps its permissions, dates,
// links and other attributes; with a path it writes there and leaves the source
// alone. A partial handle re-reads the source and makes the accepted edits again.
// FILE_CHANGED: another program changed the file since it was opened; nothing was
// written. A disk without room for a longer file leaves it as it was (IO_FAILED). After
// that, a failure (SAVE_FAILED), a crash or a power cut can leave it half written.
// A failed save keeps the edits, for a retry or another path, unless the open file or
// its file may be half done: isValid() is false then, and it must be reopened.
const buffer = audioFile.getFileBuffer(); // Get modified data (throws INVALID_ARGUMENT on a partial load — open with { partial: false } — and a code of the category "file" if WASI path-mode read-back fails; never returns empty on failure)

// Media checksum: the same digest as the Simple API's readMediaChecksum(), from
// an already-open handle. Returns `MediaChecksum` — { algorithm, hex,
// bytesHashed, source }, where `source` is a `ChecksumSource`. The file's bytes
// are what get hashed, never the handle's partial window bytes; pass
// `MediaChecksumOptions` ({ basis: "pcm" }) for FLAC's STREAMINFO MD5, which
// throws UNSUPPORTED_OPERATION on anything else. `ChecksumAlgorithm` is the
// digest name ("sha256" for the payload, "md5" for STREAMINFO).
const sum = await audioFile.mediaChecksum(); // { algorithm: "sha256", hex, bytesHashed, source: "audio-payload" | "file" }

// Convenience methods (open + edit + save + dispose in one call)
await taglib.edit("song.mp3", (file) => {
  file.tag().setTitle("New");
}); // Auto-saves to disk for paths, returns Uint8Array for buffers
await taglib.updateFile("song.mp3", { title: "New", artist: "New" }); // Shorthand

// PropertyMap (advanced metadata)
import { PROPERTIES } from "taglib-wasm"; // Type-safe property keys
const allProps = audioFile.properties(); // { albumArtist: ["..."], bpm: ["120"], ... }
audioFile.getProperty(PROPERTIES.musicbrainzTrackId.key); // string[] | undefined
audioFile.setProperty(PROPERTIES.replayGainTrackGain.key, "-3.5 dB");
audioFile.removeProperty(PROPERTIES.replayGainTrackGain.key); // clears
audioFile.setProperties({ albumArtist: ["VA"], composer: ["Bach"] });

// Clearing contract: writing an EMPTY value removes the
// property — setProperty(key, "") and removeProperty(key) are equivalent on
// both backends. setProperties merges on both backends: keys it omits are left
// unchanged, and an empty array, "" or [""] removes.

// Not-stored contract: setProperties() returns the keys that no tag of the file
// can hold in full, as you wrote them ([] when all is stored): an artist on a MOD
// file, a BPM of 70000 on MP4, which keeps the number it had. The rest is written.
// setProperties(props, { strict: true }) throws PROPERTY_NOT_STORED instead, and
// writes nothing. setProperty() and tag() do not report.

// Read contract: properties() returns every property that has a text value, and
// never an empty one; getProperty() always agrees. A field that is empty,
// encrypted or not text doesn't appear (MP3: find it with getId3v2Frames()). So
// a map read from one file never clears anything when written to another.

// Write-back contract: a value written exactly as a getter returned it is NO
// edit, for every getter/setter pair, in every format. So
// setProperties({ ...audioFile.properties(), title: ["New"] }) edits the title
// alone. A value that differs replaces every copy of the field in the file. An
// empty list removes: setRatings([]) also deletes a rating such as "3/5".
// Removing a tag (stripId3Tags(), save({ id3v1: "remove" })) loses no property
// that was shown: what only that tag holds moves to the format's own tag first.
// stripId3Tags() throws PROPERTY_NOT_STORED, and removes nothing, for a field whose
// name a Vorbis comment cannot hold (details.keys, such as "GRößE").

// Tag shape contract: tag READS are arrays everywhere —
// readTags/readTagsBatch/scanFolder, properties(), and getProperty() all
// return string[] (undefined = no text value). Scalars exist only in the typed
// accessors (tag().title, several values joined with " / ", TagLib's own
// Tag::joinTagValues convention, for every format) and the write side
// (setProperty takes a single value; use setProperties for multi).
// First-value idiom: getProperty(k)?.[0].

// Ratings (normalized 0.0-1.0)
audioFile.getRating(); // number | undefined
audioFile.setRating(0.8); // 4/5 stars
audioFile.setRating(0.8, "user@example.com");

// Chapters (MP3 ID3v2 CHAP; MP4 QuickTime track / Nero chpl; non-finite times reject;
// ID3 CHAP/QuickTime/both cap at 4,294,967,295 ms, Nero chpl up to 922,337,203,685,477 ms; no NUL in any text)
audioFile.getChapters(); // Chapter[]: { startTimeMs, endTimeMs?, title?, id?, source? }
audioFile.setChapters([{ startTimeMs: 0, title: "Intro" }]); // replaces all
audioFile.setChapters([{ startTimeMs: 0, title: "Intro" }], {
  mp4ChapterStyle: "both",
});
audioFile.setChapters([]); // clears all chapters

// Synchronized ID3v2 frames (MP3/ADTS AAC only): SYLT + ETCO
audioFile.getSynchronizedLyrics(); // SynchronizedLyrics[] (one per SYLT frame)
audioFile.setSynchronizedLyrics([
  {
    language: "eng",
    type: "lyrics", // SyltType; timestampFormat: "ms" | "mpegFrames"
    lines: [{ timeMs: 0, text: "First line" }],
  },
]); // replaces every SYLT frame; [] clears
audioFile.getEventTimingCodes(); // EventTimingCodes | null
audioFile.setEventTimingCodes({
  timestampFormat: "ms",
  events: [{ timeMs: 0, type: "introStart" }], // EtcoEventType | number
}); // null removes the ETCO frame

// Opus: audioProperties() also exposes outputGainDb (OpusHead gain, RFC 7845)

// BWF bext + iXML (WAV/FLAC only); the setters throw UNSUPPORTED_OPERATION on
// other formats, the getters return undefined
audioFile.getBext(); // BroadcastAudioExtension | undefined (parsed EBU 3285 chunk)
// setBext takes a complete BroadcastAudioExtension — read-modify-write:
const bext = audioFile.getBext();
if (bext) audioFile.setBext({ ...bext, description: "Take 1" });
audioFile.getBextData(); // raw bext bytes | undefined; setBextData(null) removes
audioFile.getIxml(); // raw iXML string | undefined; setIxml(null) removes
// Also: import { bwf } from "taglib-wasm"; bwf.decodeBext(rawBytes) / bwf.encodeBext(obj)

// MP4 items (MP4/M4A only). Standard atoms take TagLib's item name ("trkn",
// "©nam"); a freeform atom takes the full `----:mean:name` key. Each call
// changes exactly the atom it names through TagLib's item API. getMP4Item
// answers the exact atom (a `----:...:TRACKNUMBER` twin does not answer
// "trkn"), and a pending write is visible before save, normalized like a fresh
// read (trkn "07/09" reads "7/9", cpil "true" reads "0"). A property
// write keeps the spelling of an atom that is there, and gives a new one its
// usual spelling (iTunNORM).
audioFile.getMP4Item("----:com.apple.iTunes:iTunNORM"); // string | undefined
audioFile.setMP4Item("----:com.apple.iTunes:MOOD", "Happy");
audioFile.removeMP4Item("----:com.apple.iTunes:MOOD");
// covr, stem and chpl are rejected with INVALID_ARGUMENT (use getPictures() /
// getChapters()); rtng is the advisory byte, an integer 0-255 ("" removes).

// Typed MP4 freeform atoms — the lossless path for binary/typed items
// (Acoustid fingerprints, vendor tags) that properties() would coerce to text.
// One item per data value; an empty array clears every freeform item, and a
// typed replacement and a property write agree (the later write wins).
audioFile.getMP4FreeformItems(); // MP4FreeformItem[]
audioFile.setMP4FreeformItems([
  {
    mean: "com.apple.iTunes",
    name: "Acoustid Fingerprint",
    type: "implicit",
    value: fingerprintBytes,
  },
]);
// MP4FreeformItem = { mean, name, type, typeCode?, value } — type is the
// AtomDataType name ("implicit"|"utf8"|"utf16"|"jpeg"|"png"|"integer"|"bmp"|
// "undefined"|"other"); value is a string for utf8, a number for a 4-byte
// integer, and bytes for every other type. An untyped binary atom reads as
// "implicit"; a non-4-byte integer reads as "other" with typeCode + raw bytes.

// Raw ID3v2 frames (escape hatch, any format with ID3v2): { id, data, flags? }[]
audioFile.getId3v2Frames("TXXX"); // every frame with this ID
const rgadBody = new Uint8Array([/* raw frame body bytes */]);
audioFile.setId3v2Frames("RGAD", [rgadBody]); // replaces ALL frames with this ID
audioFile.removeId3v2Frames("NCON"); // = setId3v2Frames("NCON", [])
// data excludes the 10-byte frame header; bytes round-trip verbatim for
// frames TagLib doesn't model. Frames are built with TagLib's frame factory:
// a modeled ID (TIT2, COMM, APIC, ...) becomes that real frame type and typed
// getters see it immediately; a save renders it through TagLib and may
// normalize the bytes. Raw and typed writes act on the same live tag, so for
// the same ID the later write wins. setId3v2Frames replaces every frame with
// that ID ([] removes them). flags is reserved for forward compat and is never
// populated on read. A save keeps the flags of untouched ID3v2.4 frames.
```

### RatingUtils

```typescript
import { RatingUtils } from "taglib-wasm";
const { normalized, popm } = RatingUtils;

RatingUtils.toPopm(normalized(0.8)); // PopmRating(196)
RatingUtils.fromPopm(popm(196)); // NormalizedRating(0.8)
RatingUtils.toStars(normalized(0.8)); // 4
RatingUtils.fromStars(4); // NormalizedRating(0.8)
RatingUtils.toPercent(normalized(0.8)); // 80
```

## Folder API Reference

```typescript
import { exportFolderMetadata, findDuplicates, scanFolder } from "taglib-wasm";
// Batch writes live in the Simple API (writeTagsBatch / editTagsBatch), the
// single batch-write convention; the Folder API's updateFolderTags was
// removed in their favor.
```

```typescript
// Scan (Node.js/Bun/Deno only)
const result = await scanFolder("/music", {
  recursive: true,
  extensions: [".mp3", ".flac"],
  onProgress: (processed, total, file) => { ... },
});
// result.items[]: { status, path, tags, properties?, hasCoverArt?, dynamics? }
// dynamics: { replayGainTrackGain?, replayGainAlbumGain?, appleSoundCheck? }

// Find duplicates
const dupes = await findDuplicates("/music", { criteria: ["artist", "title"] });

// Export
await exportFolderMetadata("/music", "./catalog.json");
```

### Album grouping (read-only)

`scanForAlbums` scans a folder and groups the result into albums with disc
subdivisions; `groupAlbums` is the pure, synchronous core over an existing
`scanFolder` result (runtime-agnostic — browsers included).

```typescript
import { groupAlbums, scanForAlbums } from "taglib-wasm";

const { albums, singles, unmatched, errors } = await scanForAlbums("/music", {
  recursive: true,
});

// albums[].discs[] — one per resolved disc number
// albums[].items[] — every file, each carrying its own resolution:
//   item.albumDir    — the album folder the file was attributed to
//   item.discNumber  — resolved disc (tag wins, folder is the fallback)
// albums[].directory — common album folder (for cover lookup)
// albums[].compilation — true/false from tag agreement (COMPILATION/TCMP/cpil),
//                        undefined when tags are absent or disagree
// singles[] — ok items whose resolved album has exactly one file
// unmatched[] — untagged files with no folder title evidence
// errors[] — per-file scan errors

// Pure core (no I/O): group any FolderScanResult
const grouped = groupAlbums(scanResult, {
  minFolderConfidence: "high", // drop weak folder disc evidence
  flatDiscPrefixes: true, // parse "1-01"/"101" filename discs
  folderFallback: true, // group untagged files by folder
});
```

Semantics: embedded tags are authority, folder/filename structure is evidence
(confidence tiers, sibling corroboration); a single-file album is a `single`,
not an album; per-file `albumDir`/`discNumber` is the resolution consumers key
UI and lint buckets by. Folder disc recognition covers `CD1`, `Disc One`,
`DVD 1`, `Album (Disc 1)`, `Volume 1`, `Bonus Disc` (gated), bare numbers, and
flat filename prefixes (`1-01`, `101`); plain `Bonus`/`Extras` are never discs.

Standalone recognizer (no resolve-to-parent semantics — the caller decides
what the parse means). The grammar is PURE — no Wasm, no runtime deps — and is
declared as such: import it from the dedicated `taglib-wasm/disc-folder`
subpath (also exports the pure `groupAlbums` core and its types), which CI
verifies stays dependency-free. Browser/UI consumers must use
the subpath rather than the main entry:

```typescript
import { discFolderInfo } from "taglib-wasm/disc-folder";

discFolderInfo("CD1"); // { kind: "exact", gated: false, number: 1, confidence: "high", ... }
discFolderInfo("Tape 4"); // { kind: "exact", gated: true,  number: 4, confidence: "low" }
discFolderInfo("Album (CD D)"); // { kind: "embedded", gated: true, number: undefined, title: "Album", ... }
discFolderInfo("Greatest Hits"); // undefined
```

Title-word markers (`tape`, `vinyl`, `cassette`, `lp`, `record`) and side
letters (`CD D`) are gated: they only act as disc evidence with sibling
corroboration, so real album titles like "Tape 4" are not misread as discs.

## Import Patterns

```typescript
// Deno (npm specifier)
import { TagLib } from "npm:taglib-wasm";
import { readTags } from "npm:taglib-wasm/simple";

// Node.js / Bun
import { TagLib } from "taglib-wasm";
import { readTags } from "taglib-wasm/simple";

// Type imports
import type { AudioProperties, FolderScanResult, Tag } from "taglib-wasm";

// Errors
import { isTagLibError, TagLibError } from "taglib-wasm";
```

The barrel is tree-shaken to leaf granularity by esbuild, rollup, vite, and
webpack — importing `TagLib` does not pull in the Folder or Web API, and
`index` vs `simple` is not a size lever (both are ~157 KB in a browser bundle,
~202 KB in a Node bundle). `./folder` is Node-only in a browser build (it walks
a filesystem; a loud build error is the contract); `./web` has its own `browser`
condition and builds there, resolving `taglib-web.wasm` alone. The browser
entries (`index.browser.ts`, `simple.browser.ts`, `web.browser.ts`) must export
every browser-capable Node export and no others — `tests/browser-entry-surface.test.ts`
holds the classification. `sideEffects` names only the `*.workerd.js` and `*.unwasm.js` files: a bundler drops their one statement
otherwise. Measured numbers, the
exact bundler invocations, and the method: README § "Bundle Size and
Tree-Shaking".

## Key Behaviors

**Runtime auto-detection**: WASI backend for Node.js/Bun/Deno (seek-based filesystem I/O).
Emscripten for browsers (a `File` loads a header/footer window by default; the
whole file with `{ partial: false }`). No configuration needed.

**Deno compile**: `TagLib.initialize()` auto-detects compiled mode. For custom Wasm
paths: `import { initializeForDenoCompile } from "taglib-wasm"`. For offline,
embed with `deno compile --allow-read --include taglib-web.wasm myapp.ts` (Deno 2.9+; for 2.4 to 2.8,
embed a copy named `taglib-web.bin` and pass that path to `initializeForDenoCompile()`).

**Memory**: Simple API auto-manages. Full API requires `using` (preferred) or `dispose()`; a best-effort
FinalizationRegistry also releases a forgotten handle when its wrapper is garbage-collected, but that path
is non-deterministic — explicit disposal is still the contract.
WASI path mode (Node.js/Bun/Deno with file paths) reads and saves the file in parts, so
memory use does not grow with the file, only with its tags and pictures. A file can be
larger than 2 GB.
Buffer mode (browsers, or when passing Uint8Array) uses ~2x file size.

**Supported formats**: MP3 (ID3v1/v2), ADTS/raw AAC, MP4/M4A, FLAC, OGG (Vorbis,
FLAC, Speex), WAV (incl. RF64/BW64), Opus, APE, MPC, WavPack, TrueAudio,
Matroska/WebM. Auto-detected from content.

**Tag mapping**: All format-specific tag names normalized to camelCase via `properties()`.
Example: ID3v2 `TPE2` / Vorbis `ALBUMARTIST` / iTunes `aART` → `albumArtist`.
**Read-side aliases**: legacy wire names resolve to the canonical
property — `ALBUM ARTIST`/`ALBUM_ARTIST`→albumArtist, `ORGANIZATION`→label,
`UPC`/`EAN`/`GTIN`→barcode, `TOTALTRACKS`→totalTracks, `TOTALDISCS`→totalDiscs,
`MUSICBRAINZ_ALBUMTYPE`→releaseType, `MUSICBRAINZ_ALBUMSTATUS`→releaseStatus,
`CONTENTADVISORY`/`EXPLICIT`→itunesAdvisory. `PUBLISHER` is its own property,
not a spelling of `label`.
**Track and disc totals**: a tag that stores a total of its own beside one in
the number (`"3/12"` and `TOTALTRACKS` `14`) shows its own (14), and an edit
of the number keeps it. A total of 0 is not set, as in TagLib: `"3/0"` reads
as track 3 with no total, and another tag's total for the same track shows.
Another tag's total beside a different number (`7/98`, or `7` with
`TRACKTOTAL` `98`, next to track 3) is not shown.
**Content advisory**: typed `advisory: "explicit" | "clean" | "unspecified"`
on `readTags()`/`applyTags()` — wire values `ITUNESADVISORY` "1"/"2"/"0". Stored
as the `ITUNESADVISORY` property on every format (TagLib maps it per format;
MP4 uses its native `rtng` atom); `"unspecified"` clears that property.
`DATE` is canonical on the typed surface; a `YEAR`-only file populates
`year`/`date` on read (`properties()` keeps the raw `YEAR` key). Canonical
spelling wins when a file carries both; writes through setProperties resolve
aliases to the canonical key and replace or remove every spelling of the field.

## Error Handling

Every error is a `TagLibError`; its `code` says what happened. Use `isTagLibError()`
(exported by every entry point), not `instanceof`: a second bundle, an iframe or a
Worker has its own class.

```typescript
try {
  using audioFile = await taglib.open("song.mp3");
} catch (error) {
  if (isTagLibError(error, "UNSUPPORTED_OPERATION")) {
    /* error.details.format, error.details.supportedFormats */
  } else if (isTagLibError(error)) {
    /* error.code, error.category, error.path, error.operation, error.cause */
  } else {
    throw error; // what your own callback threw, or an AbortError
  }
}
```

| `category` | Codes                                                                                      | What to do                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `input`    | `INVALID_FORMAT`, `AMBIGUOUS_FORMAT`, `PROPERTY_NOT_STORED`, `UNSUPPORTED_OPERATION`       | Skip or report the file                                                                                                   |
| `file`     | `FILE_NOT_FOUND`, `PERMISSION_DENIED`, `PATH_OUTSIDE_SANDBOX`, `FILE_CHANGED`, `IO_FAILED` | Check the path or permissions; reopen after another program's change                                                      |
| `save`     | `SAVE_REFUSED` (nothing written, handle usable), `SAVE_FAILED` (check the file, reopen)    | See `details.reason` of `SAVE_REFUSED`; for `"unsafe-content"`, the message starts with a slug such as `encrypted-frame:` |
| `handle`   | `HANDLE_DISPOSED`, `HANDLE_INVALIDATED`                                                    | Reopen the file                                                                                                           |
| `argument` | `INVALID_ARGUMENT` (`details.argument`)                                                    | Correct the call                                                                                                          |
| `runtime`  | `INITIALIZATION`, `ENVIRONMENT`, `OUT_OF_MEMORY`                                           | Change the environment                                                                                                    |
| `internal` | `INTERNAL`                                                                                 | Report it                                                                                                                 |

A file without cover art is no error: `exportCoverArt()` and `exportPictureByType()`
resolve `undefined`, `copyCoverArt()` resolves `0`. To post an error to another thread,
send `error.toJSON()` and use `TagLibError.from()` there. Inside the library, only
`taglibError()` (`src/errors/base.ts`) makes an error; the catalog
(`src/errors/catalog.ts`) owns each code's category and words.

## Common Mistakes

| Mistake                       | Fix                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `TagLib.open(buffer)`         | `const taglib = await TagLib.initialize(); await taglib.open(buffer)`                                                                |
| `tag.getTitle()`              | `tag.title` (properties, not getter methods)                                                                                         |
| `tag.title = "New"`           | `tag.setTitle("New")` (setter methods, not assignment)                                                                               |
| Forgetting disposal           | Use `using audioFile = ...` for automatic cleanup (a FinalizationRegistry safety net exists, but explicit disposal is deterministic) |
| Processing files sequentially | Use batch APIs with `concurrency: 8`                                                                                                 |

## Initialization Options

```typescript
await TagLib.initialize(); // Default (auto)
await TagLib.initialize({ wasmUrl: "https://cdn.example/t.wasm" }); // CDN streaming
await TagLib.initialize({ wasmBinary: arrayBuffer }); // Embedded
await TagLib.initialize({ wasmModule: importedWasm }); // A module that the build compiled (Cloudflare Workers need no option)
await TagLib.initialize({ forceWasmType: "emscripten" }); // Force backend
```

## Recipes

### Read + Write Roundtrip (Full API)

```typescript
const taglib = await TagLib.initialize();

// Simplest: edit + auto-save in one call
await taglib.edit("song.mp3", (file) => file.tag().setTitle("Updated Title"));

// Or manual control:
using audioFile = await taglib.open("song.mp3");
audioFile.tag().setTitle("Updated Title");
await audioFile.saveToFile("song.mp3");
```

### Cover Art

```typescript
import { applyCoverArt, readCoverArt } from "taglib-wasm/simple";
const cover = await readCoverArt("song.mp3");
const modified = await applyCoverArt("song.mp3", imageData, "image/jpeg");
```

### Batch Album Processing

```typescript
import { readMetadataBatch } from "taglib-wasm/simple";
const result = await readMetadataBatch(albumFiles, { concurrency: 8 });
for (const item of result.items) {
  if (item.status === "ok") {
    console.log(item.data.tags.title?.[0], item.data.properties?.duration);
  }
}
```

### Copy Tags Between Formats

```typescript
import { applyTagsToFile, readTags } from "taglib-wasm/simple";
const tags = await readTags("song.mp3");
await applyTagsToFile("song.flac", tags); // Format mapping is automatic
// Every text field, custom names ("MYCUSTOM") and lyrics go along. To change the year in
// such a copy, set both fields: { ...tags, year: 1999, date: "1999" }.
// Pictures, ratings, chapters, bext and ixml do not go along: write them with
// setPictures(), setRatings(), setChapters(), setBext(), setIxml().
// Their text forms (RATING, CHAPTER001NAME) are in notStored, unless the tags also have
// ratings or chapters.
// What a file says about its own audio stays with it, also in clearTags() and in
// setProperties(otherFile.properties()). The names are in leftOut: gapless info,
// a FLAC's speaker layout, WMA's ISVBR/PEAKVALUE/..., mp3gain's undo data, TLEN. The list
// is INTRINSIC_PROPERTIES (src/utils/tag-mapping-shared.ts). ReplayGain does go along.
```

### Cloudflare Worker

```typescript
import { TagLib } from "taglib-wasm";
let taglib: Awaited<ReturnType<typeof TagLib.initialize>> | null = null;

export default {
  async fetch(request: Request): Promise<Response> {
    taglib ??= await TagLib.initialize();
    using file = await taglib.open(new Uint8Array(await request.arrayBuffer()));
    return Response.json({
      title: file.tag().title,
      artist: file.tag().artist,
    });
  },
};
```

### Browser File Input

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
const input = document.querySelector('input[type="file"]') as HTMLInputElement;
input.addEventListener("change", async (e) => {
  using audioFile = await taglib.open((e.target as HTMLInputElement).files![0]);
  console.log(audioFile.tag().title);
});
```

## Troubleshooting

| Error                            | Cause                | Fix                                          |
| -------------------------------- | -------------------- | -------------------------------------------- |
| "Module not initialized"         | Wasm not loaded      | Ensure `await TagLib.initialize()` completed |
| "Invalid audio file format"      | Bad/unsupported file | Check file content and size (>1KB)           |
| "Cannot read property of null"   | Used after dispose   | Check disposal order                         |
| "Failed to allocate memory"      | Leak or huge file    | Use `using` or check for missing `dispose()` |
| "WebAssembly.instantiate failed" | CORS or network      | Check Wasm URL and CORS headers              |

## Contributing

This part is for work in the TagLib-Wasm repository. To use the package, stop here.

### Setup

```bash
git clone --recurse-submodules https://github.com/CharlesWiltgen/TagLib-Wasm.git
cd TagLib-Wasm
```

### Build & Test

`pnpm` is the package manager: `package.json` pins it via the `packageManager`
field and `pnpm-lock.yaml` is the lockfile — run `pnpm install` first, because
`vp` loads `vite.config.ts` strictly and aborts without the `vite-plus`
devDependency installed. `pnpm-workspace.yaml` omits `packages` on purpose: only
the root project is a workspace member, and `docs/` stays a standalone pnpm
project with its own lockfile (`docs/pnpm-lock.yaml`).

```bash
pnpm install              # Install dependencies (required before any `vp` command)
pnpm run check:all        # EVERY gate, in one command (see the note below)
pnpm exec vp check        # Format + lint gates (oxlint, type-aware rules)
pnpm exec vp test         # Tests (Vitest): every test file under tests/ and src/
pnpm exec tsc --noEmit -p tsconfig.check.json   # Type gate (includes tests/)
pnpm exec tsc --noEmit -p tsconfig.examples.json # Examples type gate
pnpm run check:examples   # Examples gate: resolution, run, working-tree guard
pnpm run api:check        # API gate: committed reports match the six entry points
pnpm run api:report       # Regenerate the reports after an intentional API change
pnpm run build:ts         # Bundle gate: catches bundler-resolution breaks
pnpm run build:wasm       # Rebuild both Wasm backends
pnpm run build:wasm:wasi  # Rebuild WASI Wasm only (requires WASI SDK 34)
```

The C++ sources build as **C++20**. TagLib upstream hardcodes C++17;
`scripts/taglib-cxx20/CMakeLists.txt` wraps `add_subdirectory` and raises the
`tag`/`tag_c` targets instead of forking `lib/taglib` or relying on `-std` flags
(CMake appends its own `-std=gnu++17` last).

The WASI binary is **not committed**: wasi-sdk's prebuilt libc++ archives embed
the builder's absolute paths, so no macOS build can match the CI/Linux build
that ships (taglib-yk7j). `.gitignore` excludes `build/taglib-wasi.wasm`; build
it locally with `pnpm run build:wasm:wasi` (WASI SDK 34), and let CI build it:
`ci.yml`'s `Build (WASI)` job uploads a `wasi-build` artifact that the test jobs
download, and the publish workflow builds it from the release commit for the
package it ships. The Emscripten binary is byte-reproducible and stays
committed, with its freshness check in `ci.yml`.

**Browser smoke (local/pre-release).** CI does not run a browser binary. The
browser loader contract (`tests/browser-loader-config.test.ts`), the browser
barrel graph (`tests/browser-entry-surface.test.ts`), and the Vite bundle check
are the CI gates. For a real browser, run:

```bash
pnpm run build          # populate dist/ (builds both Wasm backends; needs both SDKs)
pnpm run smoke:browser  # prints the harness URL
```

Open the printed URL with agent-browser and wait for
`window.__taglibSmoke.ok === true`. The page reads, writes, adds cover art, and
reads back against `dist/`. This is a release checklist item, not a CI job.
`pnpm run smoke:workers` runs the built package in workerd in CI. Workers cannot
compile Wasm at runtime, so `dist/{index,simple}.workerd.js` import
`taglib-web.wasm` and give it to the browser bundle beside them. The `*.unwasm.js`
twins do it with `?module`, which Nitro needs and older Cloudflare tools refuse. The
`workerd` condition must stay before `browser` in `exports`.

**Which tool runs what.** pnpm owns this project's dependency graph, its
lockfiles, and script/`exec` invocations. npm remains, deliberately, the
_registry client_ and _consumer proxy_: `npm pack` (`scripts/check-package-files.sh`,
`scripts/release-safe.sh`), `npm publish` / `npm view` (the release path's OIDC
trusted publishing is verified against the npm CLI), `npm install -g` for global
CLI tools (`binaryen`, `ast-grep` — npm's global bin dir is on PATH on every
runner, pnpm's is not), and `npm install` inside scratch dirs that simulate an
npm consumer (`scripts/verify-published.mjs`, `scripts/test-npm-package.sh`).
Don't "fix" those to pnpm.

`pnpm run check:all` is the authoritative gate: it runs format, lint, ast-grep,
docs coverage, knip, the public API report, the type check, the tests, the
bundle, the emitted-tree resolution and Wasm-free guards, and the toolchain
pins. The commands above are the individual gates for iterating — if you change
the gate set, change `check:all`, not this list. `pnpm exec vpr static` is the
cached commit-time subset (format + lint).

**Public API reports.** `api-report/*.api.md` are committed API Extractor
snapshots generated from the emitted `.d.ts` for all six public entry points
(`.`, `simple`, `folder`, `web`, `rating`, `disc-folder`). `pnpm run api:check`
runs in `check:all` and in the CI `API report` job; an export or signature change
fails until `pnpm run api:report` regenerates the report, so the before/after
surface is a reviewable diff. Do not hand-edit a report. The release preflight
(`scripts/release-safe.sh`) checks the reports and prints
`scripts/api-report-diff.sh` against the last published tag before the version
prompt: removed or renamed exports/signatures = major, additions = minor, no
surface change = patch. The reports and `api-extractor/` configs are repository
review artifacts, kept out of the published packages by `package.json` `files`
and `jsr.json` `publish.exclude`.

`pnpm exec vp test` is a **Vite+ built-in**, not the `test` script; use
`pnpm test` (short for the script) to run the script itself.

**Action pins.** Third-party GitHub Actions are pinned to full commit SHAs
(Sonar S7637). `pnpm run check:pins` compares each pin with the ref in its
`# vX` comment; `.github/workflows/check-action-pins.yml` runs it monthly and
opens an issue titled "Action pin drift" when a pin is stale. Update pins
deliberately and keep the comment in sync.

`pnpm run build:ts` builds the shippable bundles. Run it before pushing: it
catches bundler-resolution breaks — e.g. a JSR import that isn't an npm
dependency — that pass the test suite but break the published package.

**What actually ships.** The published package is `dist/` plus `package.json`,
`README.md`, `AGENTS.md`, `docs/guide/migrating-to-3.md`, `LICENSE`, `NOTICE` and
`legal/COPYING.LGPL` — nothing else: `src/` is not published. (`LICENSE` is the MIT text only, so GitHub detects the license;
`NOTICE` and `legal/COPYING.LGPL` carry the LGPL notice and text for the
compiled TagLib in the Wasm binaries.)
`package.json` `files` (plus npm's own auto-includes) decides what the
registry receives; `scripts/check-package-files.sh` pins that allowlist _and_ the
packed file set. The Publish workflow stages the package once, with `npm pack`, and
hands it finished to both npm publish jobs, so `npm pack` produces exactly the
published artifact, which is what makes local install tests
meaningful. `node scripts/verify-published.mjs <dir|tarball|version> [version]`
runs the artifact probes (both wasm backends under Node, plus path-mode reads and
the shipped-Wasm resolver under Deno); the Publish workflow runs it on
`publish-dir` _before_ the PUT and again from the registry afterwards.

**The action artifacts are hand-offs, so they expire in a day.** Every
`upload-artifact` step in `ci.yml` sets `retention-days: 1`: `embind-build` and
`wasi-build` are consumed by jobs in the same run (`download-artifact`);
the `coverage-lcov-*` files, one per test job, exist for a human download — SonarCloud computes its own lcov.
Published bytes ship through npm/JSR/GitHub Releases,
not through these, and the 90-day default had left 837 artifacts (476 MB) of
superseded builds behind by 2026-10-12. A day covers the hand-off and a
same-day rerun. `retention-days` is an `upload-artifact` input, not a
workflow-level key — at the top level GitHub fails the workflow's validation
run with no jobs and no logs, which reads as an unexplained red X.

**One test suite.** `pnpm exec vp test` covers every test file under `tests/`
and `src/`. The only exclusions are `tests/bun-integration.test.ts` (registered
with `bun:test`, run via `pnpm run test:bun`), `tests/cross-runtime/**` (run
under three runtimes via `tests/cross-runtime/run.sh`) and `tests/deno-*.test.ts`
(Deno's own runner, via `pnpm run test:deno`).

**Deno** is no longer the dev toolchain for formatting, linting or type checking,
and the build pipeline does not require it: the bundles are produced by `vp pack`
(configured in `vite.config.ts`), `scripts/postbuild.mjs` runs under `node`, and
the auxiliary `.ts` scripts run under `pnpm exec tsx`. Deno is still needed for
the Deno runtime test leg (`pnpm run test:deno`; the Deno arm of
`tests/cross-runtime/run.sh`) and for the JSR legs of the release workflow
(`publish-jsr` and `verify-jsr` in `publish-everywhere.yml`, OIDC-authenticated;
the package manifest is `jsr.json`, and `scripts/check-jsr-package-files.sh`
pins the file set a publish ships).

### Architecture

Two Wasm backends: **Emscripten** (browsers) and **WASI** (Node.js/Bun/Deno).
Auto-selected at runtime. Both contain TagLib and the **Wasm bridge**. TagLib is the code that
becomes 2.3.3 (planned for January 23, 2027), at the commit that `lib/taglib` pins. When 2.3.3
is released, the pin moves to its tag.

The Wasm bridge is our code inside the Wasm module (`src/capi`, in C++). It connects the
TypeScript API to TagLib, and protects data that TagLib would lose or damage in a save. Code
belongs in TypeScript, unless it has to be inside the Wasm module to work with TagLib's open file
or with the bytes around a save. Where both would work, TypeScript wins. Examples and reasons:
`docs/adr/002-the-wasm-bridge.md` in the repository.

Both are built from the same C++ sources and export the same `tl_*` functions; the
lists of both are in `build/build-wasi.sh`, and `build/build-wasm.sh` reads them there.
The names inside `taglib-web.wasm` are new in each build, so
`scripts/pair-wasm-with-glue.mjs` makes it and `taglib-wrapper.js` refuse the files of any
other build: always commit the two together.

Key files: `src/capi/taglib_live_wasi.cpp` (the `tl_*` functions),
`src/capi/taglib_read.cpp` + `src/capi/taglib_write.cpp` (reads and writes, shared
`taglib_shim_common.cpp`), `src/runtime/guest-functions.ts` (those functions as
TypeScript calls them), `src/runtime/wasi-adapter/` (the file handle of both
backends), `src/taglib.ts` (core TS API).

Dependencies are git submodules: `lib/taglib`, `lib/mpack`. (The C
`lib/msgpack` submodule was removed with the orphan Emscripten C-API path;
the Wasm bridge speaks MessagePack through `lib/mpack`, and the
TS side has an encoder/decoder pair in `src/msgpack/` built on the
`@msgpack/msgpack` runtime dependency — its one runtime dependency.)

### The backend state model (read before adding a feature)

Both backends keep **one live parsed TagLib object** as the state — there is no
write snapshot and no diff. Reads call TagLib accessors on the live object;
writes call TagLib setters on the same object; a save asks TagLib to save it.
The file handle caches the decoded read projection (`tagData` /
`rawProperties`) so repeated reads avoid re-encoding; every write invalidates
that cache, and it is never sent back as write state.

- **Every value crosses as bytes in memory that was taken first**: through `WasmArena`
  or `tl_live_input`, which raise `OUT_OF_MEMORY` when there is none. Never bind a
  function with Embind: it does not check the memory for a string, and writes over the
  other open files when there is none (taglib-mfmy.137, `tests/full-memory.test.ts`).
- **Both backends**: the handle is an integer id into `src/capi/taglib_live.cpp`.
  `tl_live_open_buffer` parses an in-memory `VectorStream`.
- **WASI only**: `tl_live_open_path`
  parses an `OverlayStream` (`src/capi/core/overlay_stream.h`): the file is read
  where it is, and what TagLib writes is held in memory as pieces between the
  ranges of the file. A save renders into those pieces. The handle stays bound
  to its path, and `tl_live_settle_source` marks the pieces as written.
- **Property writes share one merge boundary**: `src/taglib/property-merge.ts`
  resolves public/alias keys to the same field identity and merges a caller's
  partial update onto the live native property map, preserving untouched wire
  spellings before TagLib's `File::setProperties()` applies the merged map.
  Simple/batch writers submit only their normalized input.
- **Partial loading** keeps only the header and footer windows in memory. The
  handle parses a read-only window stream for reads: head at offset 0, tail at
  its real file offsets, and the true total length over an opaque gap, so
  length- and position-based measurements are truthful. A read that touches a
  window spans head, gap and tail as one logical range (so TagLib's backward
  Ogg page search can reach the tail); a read wholly inside the gap returns
  nothing. Every mutation the physical owner accepts is recorded as the
  caller's own call (`src/taglib/partial-edits.ts`); a call that returns false
  is not. A save re-reads the complete source, opens a fresh full handle,
  replays the recorded calls through TagLib's setters, saves, and writes the
  result.
  Full handles never replay: they save the live object directly.
- **Writing** goes through one synchronous function (`commitContent` in
  `src/utils/publish.ts`), so no other code of the program runs between the
  check and the write. The file itself is changed (owner decision, 2026-12-22):
  it is opened for writing first, and the descriptor must be the version of the
  file that the save is for, else `FILE_CHANGED`. Only then the save is rendered,
  so a target that cannot be written changes nothing in the open file. Only what
  differs from the file is written, and a save that writes nothing does not count
  as a change for other open files. What goes beyond the old end is
  written first; if the disk is full, the file gets its old length back. Each of
  the two parts ends with a flush, as a write can succeed for data that the disk
  never takes; only a file system that cannot flush goes without. Then
  the ranges that move are written in an order in which none overwrites what is
  still to be read, and last what TagLib wrote. A new file is made exclusively,
  and taken away if it cannot be finished; a dangling symlink is an error. The
  handle settles to the identity of the descriptor, never of the path. A string
  open path is bound once before the first await; a save-as keeps the open-time
  identity, so a later `save()` to a source replaced in the meantime rejects.
- **Save failure policy**: a save that leaves the file as it was costs no edit.
  The live handle is invalidated only where TagLib's own save broke off in it, or
  where its file is half written or could not be loaded again (`runSave` in
  `src/taglib/persistence.ts`). Every later save then rejects until the file is
  reopened. A partial handle's save renders a copy, so a failure there does not
  touch the handle. Overlapping `saveToFile()` calls serialize in
  order, and `save()` throws while one is in flight.

#### Rules when adding or changing an `AudioFile` method

1. Implement it on **both** backends (share C++ helpers where possible), or make
   it fail loudly on the one that lacks it. Silent no-ops are how backend-specific
   bugs hide.
2. Add a parity test that runs the **same scenario** on both backends —
   `forEachBackend()` / `BackendAdapter` (`tests/backend-adapter.ts`), or
   a loop over `TagLib.initialize({ forceWasmType })`. Without `forceWasmType`
   the detector selects the WASI backend, so such a test is _not_ parity coverage.
3. Prefer one seed-then-assert scenario looped over both backends, so the test
   can actually fail on divergence.
4. A write must name only the fields it changes and preserve untouched native
   spellings; never rebuild a tag from its lossy public property projection.
5. Tests must prove they exercised the intended loading mode (for partial
   loading, assert the handle really is partial), not just pass on a full load.
6. Update `tests/PARITY-COVERAGE.md`, the per-method × backend matrix.

#### Regression tests must be observed failing

Two traps from the 1.6.1 cycle, each of which produced tests that could never
fail:

1. **A test written after its fix, verified only by "it is green".** That
   proves the test agrees with current behavior, not that it detects the
   defect. The worst case certified data loss for a full review round: a guard
   asserted a COMM frame _count_ that the broken path also satisfied while it
   destroyed the frame's payload. A regression test must be **observed
   failing** against the defect — write it first, or mutation-verify it
   afterwards by reverting the fix. Corollary: assert what the defect actually
   destroys, not a proxy for it.
2. **A parity instance that cannot fail.** Tests here loop over
   `["wasi", "emscripten"]`. When a defect is one-backend, the other backend's
   instance is a _baseline_ asserting cross-backend agreement, not a guard —
   yet both render identically as `ok`, so the suite reads as double the
   coverage it has. Label a baseline instance as such (a comment suffices),
   and never pin an expectation to a known-broken value: a test asserting the
   defect can only fail once somebody fixes the bug.

Mechanical note: tests load the prebuilt `build/*.wasm`, so reverting C++
source proves nothing without a rebuild. Mutation-verifying C++ means either
rebuilding (~5 min per backend) or swapping in a binary from a commit that
genuinely predates the fix — verify it by hash, because binaries are sometimes
staged in a different commit than the source change they carry.

See `.github/CONTRIBUTING.md` for full contributor guide.
