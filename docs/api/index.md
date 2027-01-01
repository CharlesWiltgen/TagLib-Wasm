# TagLib-Wasm API Reference

Complete API documentation for TagLib-Wasm, a WebAssembly port of TagLib for
JavaScript/TypeScript.

## Table of Contents

- [Simple API](#simple-api)
  - [readTags()](#readtags)
  - [applyTags()](#applytags)
  - [applyTagsToFile()](#applytagstofile)
  - [readProperties()](#readproperties)
  - [clearTags()](#cleartags)
  - [readFormat()](#readformat)
  - [isValidAudioFile()](#isvalidaudiofile)
  - [readMetadata()](#readmetadata)
  - [readMediaChecksum()](#readmediachecksum)
  - [getTagLib()](#gettaglib)
  - [setBufferMode()](#setbuffermode)
  - [Batch Processing](#batch-processing)
    - [readTagsBatch()](#readtagsbatch)
    - [readPropertiesBatch()](#readpropertiesbatch)
    - [readMetadataBatch()](#readmetadatabatch)
- [Folder API](#folder-api)
  - [scanFolder()](#scanfolder)
  - [writeTagsBatch()](#writetagsbatch)
  - [findDuplicates()](#findduplicates)
  - [exportFolderMetadata()](#exportfoldermetadata)
- [Full API](#full-api)
  - [TagLib Class](#taglib-class)
    - [taglib.edit()](#taglib-edit)
    - [taglib.copyWithTags()](#taglib-copywithtags)
  - [AudioFile Class](#audiofile-class)
  - [Types and Interfaces](#types-and-interfaces)
- [Workers API](#workers-api)
- [Error Handling](#error-handling)
- [Memory Management](#memory-management)

## Simple API

The Simple API provides the easiest way to read and write audio metadata. Every
function takes an [`AudioFileInput`](#audiofileinput) — a file path (string),
buffers (Uint8Array/ArrayBuffer), a browser `File`, or a
[`NamedAudioInput`](#namedaudioinput): a buffer paired with a name, used as the
filename hint for format selection and to correlate batch results back to their
source.

### readTags()

Read metadata tags from an audio file.

```typescript
function readTags(
  input: AudioFileInput,
  options?: { includeProperties?: string[] },
): Promise<ExtendedTag>;
```

#### Parameters

- `input`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`
- `options`: Optional read options. `includeProperties` names raw WIRE keys
  (e.g. `"CATALOGNUMBER"`) outside the modeled typed set; matching values
  surface in `extraProperties` under their exact wire names. Absent keys are
  omitted, not empty arrays — and read-only: `applyTags()` never writes them
  back.

#### Returns

Promise resolving to an `ExtendedTag` object (the basic `Tag` fields shown below
plus extended metadata):

```typescript
interface Tag {
  title?: string[];
  artist?: string[];
  album?: string[];
  comment?: string[];
  genre?: string[];
  year?: number;
  track?: number;
}
```

#### Example

```typescript
import { readTags } from "taglib-wasm/simple";

// From file path (Node.js/Bun/Deno only)
const tags = await readTags("song.mp3");
console.log(tags.title?.[0], tags.artist?.[0]);

// From buffer
const buffer = await Deno.readFile("song.mp3");
const tagsFromBuffer = await readTags(buffer);

// From ArrayBuffer
const arrayBuffer = await fetch("song.mp3").then((r) => r.arrayBuffer());
const tagsFromArrayBuffer = await readTags(arrayBuffer);

// From File object (browsers)
const file = (document.getElementById("file-input") as HTMLInputElement)
  .files![0];
const tagsFromFile = await readTags(file);
```

A field that is typed as a number or a boolean is left out where its text is none, such as a
disc number of `A1` or a compilation flag of `maybe`.
[`properties()`](#properties) gives the text of every field.

### applyTags()

Apply metadata tags to an audio file and return the modified buffer. The input
file is not modified — a path is read, not written; use
[`applyTagsToFile()`](#applytagstofile) to update a file in place.

Tags are applied as property edits: only the fields you name change, in every
tag of the file that holds them, and every other field keeps its bytes. On MP4
that includes typed or binary freeform atoms, such as an integer `BARCODE`.

```typescript
function applyTags(
  input: AudioFileInput,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): Promise<AppliedTags>;

interface AppliedTags {
  bytes: Uint8Array<ArrayBuffer>;
  notStored: string[];
  leftOut: string[];
}
```

#### Parameters

- `input`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`
- `tags`: Object containing tags to apply (partial update supported, type
  `Partial<TagInput>`)
- `options`: `{ strict: true }` throws a `TagLibError` with the code
  `PROPERTY_NOT_STORED` instead, and writes nothing, when the file cannot store
  one of the fields

#### Returns

Promise resolving to `bytes`, the modified audio file, `leftOut`, the
[fields of the audio of another file](#fields-of-the-audio), and `notStored`, the
fields that were not stored, by the names you used. It is empty when everything is
stored, and otherwise has:

- what no tag of the file can hold: a MOD file has a title but no artist. See
  [`setProperties()`](#setproperties) for what counts.
- a name that is no tag field: `ALBUM` for `album`, or a misspelling.
- the field that lost where two of the same property say different things.

These are the fields that share a property: `year` and `date`, `track` and `trackNumber`,
`advisory` and `itunesAdvisory`. `readTags()` gives both. After a change of one, a write to
the same file takes the one you changed. In a write to **another** file both are new, so the
second of each pair counts. To copy tags with another year, set both:

```typescript
import { applyTagsToFile, readTags } from "taglib-wasm/simple";

const tags = await readTags("song.mp3");
await applyTagsToFile("copy.flac", { ...tags, year: 1999, date: "1999" });
```

The result of `readTags()` can be given as it is. Its text fields, custom names and
lyrics are written; pictures, ratings and chapters have methods of their own
(`setPictures()`, `setRatings()`, `setChapters()`), and so have the broadcast data of a WAV
file (`setBext()`, `setIxml()`). Some formats state a rating or chapters
as text, such as `RATING` or `CHAPTER001NAME`: `notStored` names these unless `tags` also
has `ratings` or `chapters`, and `setProperty()` writes them.

#### Fields of the audio

What a file says about its own audio is not written either, for it would be wrong in another
file: with the gapless information of a shorter song, players cut the sound. The file keeps
what it says itself, and `leftOut` names each such field for which the tags have another
value. That is no failure, and `{ strict: true }` does not throw for it. An empty value
removes such a field. To write such a value
yourself, use `setProperty()`:

| Written by          | Fields                                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Apple               | `iTunSMPB` (gapless playback), `ENCODING PARAMS`                                                                                                                                  |
| The FLAC tools      | `WAVEFORMATEXTENSIBLE_CHANNEL_MASK` (speaker layout)                                                                                                                              |
| Windows Media       | `ISVBR`, `VBRPEAK`, `PEAKVALUE`, `AVERAGELEVEL`, `DEVICECONFORMANCETEMPLATE`, `WMFSDKVERSION`, `WMFSDKNEEDED`, `MEDIAFOUNDATIONVERSION`, and the four that begin with `WM/WMADRC` |
| mp3gain and aacgain | `MP3GAIN_UNDO`, `MP3GAIN_MINMAX`, `MP3GAIN_ALBUM_MINMAX`, `REPLAYGAIN_UNDO`, `REPLAYGAIN_TRACK_MINMAX`, `REPLAYGAIN_ALBUM_MINMAX`                                                 |
| ID3v2 (`TLEN`)      | `LENGTH`                                                                                                                                                                          |

ReplayGain, Sound Check and R128 values are written.

#### Example

```typescript
import { applyTags } from "taglib-wasm/simple";

// Update specific tags from file path
const { bytes: modifiedBuffer } = await applyTags("song.mp3", {
  title: "New Title",
  artist: "New Artist",
  year: 2024,
});

// Write the modified file
await Deno.writeFile("song-updated.mp3", modifiedBuffer);

// See what a file cannot hold
const { bytes, notStored } = await applyTags("song.mod", {
  title: "New Title",
  artist: "New Artist",
});
console.log(bytes.length, notStored); // ..., ["artist"]

// From File object (browsers)
const file = (document.getElementById("file-input") as HTMLInputElement)
  .files![0];
const { bytes: modifiedBufferFromFile } = await applyTags(file, {
  title: "New Title",
  artist: "New Artist",
});
```

### applyTagsToFile()

Update metadata tags in an audio file and save changes to disk.

Calls for the same file may run at the same time. They take turns, also with
`TagLib.updateFile()`, `TagLib.copyWithTags()`, `writeTagsBatch()` and the
functions that import or copy cover art, so every edit reaches the file and the
result is that of the same calls one after the other. Functions that run a callback of
yours, `TagLib.edit()` and `editTagsBatch()`, do not wait for these: await one
before you start the other.

On MP4 a tag update changes only the atoms of the fields it names: a typed or
binary freeform atom (for example an Apple-mean integer `BARCODE`) survives
every property write and clear, and only the exact-item methods
(`removeMP4Item()`, `setMP4FreeformItems()`) remove it. See
[Differences from TagLib](../concepts/differences-from-taglib.md#mp4-a-property-write-rewrites-atoms-the-property-map-cannot-represent).

```typescript
function applyTagsToFile(
  file: string,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): Promise<TagWriteResult>;

interface TagWriteResult {
  notStored: string[];
  leftOut: string[];
}
```

#### Parameters

- `file`: File path as a string (required for disk operations)
- `tags`: Object containing tags to update (partial update supported, type
  `Partial<TagInput>`)
- `options`: `{ strict: true }` throws a `TagLibError` with the code
  `PROPERTY_NOT_STORED` instead, and writes nothing, when the file cannot store
  one of the fields

#### Returns

Promise that resolves when the file has been successfully updated on disk, with
`notStored`, the fields that the file cannot hold, and `leftOut`, the fields of the audio of
another file, as in [`applyTags()`](#applytags).

#### Example

```typescript
// Update tags in place
await applyTagsToFile("song.mp3", {
  title: "New Title",
  artist: "New Artist",
  year: 2024,
});
// File on disk now has updated tags

// Update only specific tags
await applyTagsToFile("song.mp3", {
  genre: "Electronic",
});
```

### readProperties()

Read audio properties from a file.

```typescript
function readProperties(input: AudioFileInput): Promise<AudioProperties>;
```

#### Parameters

- `input`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`

#### Returns

Promise resolving to an `AudioProperties` object:

```typescript
interface AudioProperties {
  readonly duration: number; // Duration in seconds
  readonly bitrate: number; // Bitrate in kb/s
  readonly sampleRate: number; // Sample rate in Hz
  readonly channels: number; // Number of audio channels
  readonly bitsPerSample: number; // 0 if not applicable or unknown
  readonly codec: AudioCodec; // Audio codec (e.g., "AAC", "ALAC", "MP3", "FLAC", "PCM")
  readonly containerFormat: ContainerFormat; // Container format (e.g., "MP4", "OGG", "MP3", "FLAC")
  readonly isLossless: boolean; // True for lossless/uncompressed formats

  // Format-specific extras, absent when not meaningful for the format
  readonly durationMs?: number; // Duration in milliseconds (more precise than `duration`)
  readonly codecId?: string; // MP4/M4A only — raw sample-entry four-CC ("mp4a", "alac", "ec-3", "fLaC")
  readonly mpegVersion?: number; // MPEG version (1, 2, 2.5, or 4 for ADTS; MP3/ADTS only)
  readonly mpegLayer?: number; // MPEG layer (1, 2, or 3; 0 for ADTS)
  readonly isEncrypted?: boolean; // DRM-encrypted (when the format reports it; MP4/ASF always)
  readonly formatVersion?: number; // Format-specific version number (APE, WavPack, TTA, …)
  readonly bitrateMode?: BitrateMode; // Bitrate mode (MP3 only)
  readonly outputGainDb?: number; // OpusHead output gain in decibels (Opus only)
  readonly mpeg?: MpegAudioProperties; // Xing/Info/VBRI + LAME extension (MPEG only)
}
```

Format-narrowed variants are described by
[`TypedAudioProperties`](#typedaudioproperties) — e.g. an MP3 gains required
`mpegVersion`/`mpegLayer` after `file.isFormat("MP3")`.

#### Example

```typescript
const props = await readProperties("song.mp3");
console.log(`Duration: ${props.duration}s`);
console.log(`Bitrate: ${props.bitrate} kbps`);
console.log(`Sample rate: ${props.sampleRate} Hz`);
console.log(`Channels: ${props.channels}`);
console.log(`Container: ${props.containerFormat}`);
console.log(`Codec: ${props.codec}`);
console.log(`Lossless: ${props.isLossless}`);

// Container vs Codec:
// - Container format: How audio data and metadata are packaged
// - Codec: How audio is compressed/encoded
//
// Examples:
// MP4 container (.m4a) can contain AAC or ALAC
// OGG container can contain Vorbis, Opus, FLAC, or Speex
// MP3 and FLAC are both container and codec
```

### clearTags()

Remove the metadata modeled by the library from an audio file and return the
stripped content: the text properties exposed by `properties()`, plus the
dedicated structured fields (pictures, lyrics, ratings, chapters, synchronized
ID3v2 frames, and BWF bext/iXML when present). Tag constructs outside those
surfaces — for example raw/unmodeled ID3v2 frames, unmapped MP4 atoms, or MP4
freeform items the `PropertyMap` does not represent — are not named by this
sweep and may remain; clear those through their exact accessors
(`setMP4FreeformItems([])`, `removeMP4Item()`, `removeId3v2Frames()`, ...).
The input file is not modified — a path is read, not
written.

What the file says about its own audio is not metadata, and stays: the fields in the
[table of `applyTags()`](#applytags), such as Apple's gapless information (`iTunSMPB`),
without which albums that run together get short gaps, and a FLAC's cue sheet.

```typescript
function clearTags(file: AudioFileInput): Promise<Uint8Array<ArrayBuffer>>;
```

#### Parameters

- `file`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`

#### Returns

Promise resolving to the modified audio file as `Uint8Array`, with the modeled
text properties and structured metadata cleared.

#### Example

```typescript
const stripped = await clearTags("song.mp3");
await Deno.writeFile("song-clean.mp3", stripped);
```

### readFormat()

Detect the audio format of a file.

```typescript
function readFormat(file: AudioFileInput): Promise<FileType | undefined>;
```

#### Parameters

- `file`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`

#### Returns

Promise resolving to the detected `FileType` (e.g. `"MP3"`, `"FLAC"`, `"MP4"`),
or `undefined` when the content is no audio, is damaged, or fits several formats.
A file that cannot be read throws, for example with the code `FILE_NOT_FOUND`: that
says nothing about its format.

#### Example

```typescript
const format = await readFormat("song.mp3");
if (format === "FLAC") {
  // lossless-specific handling
}
```

### isValidAudioFile()

Check whether the input is an audio file that TagLib can read. It is safe to call on
untrusted input.

```typescript
function isValidAudioFile(file: AudioFileInput): Promise<boolean>;
```

#### Parameters

- `file`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`

#### Returns

Promise resolving to `true` for such a file, and to `false` when the content is no
audio, is damaged, or fits several formats. A file that cannot be read throws, for
example with the code `FILE_NOT_FOUND`, and so does a Wasm module that does not start.

#### Example

```typescript
if (await isValidAudioFile(buffer)) {
  const tags = await readTags(buffer);
}
```

### readMetadata()

Read complete metadata for a single file — tags, audio properties, cover-art
presence, and audio dynamics — in one call. Single-file companion to
[`readMetadataBatch()`](#readmetadatabatch).

```typescript
function readMetadata(
  file: AudioFileInput,
  options?: { includeProperties?: string[] },
): Promise<FileMetadata>;
```

#### Parameters

- `file`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`
- `options`: Optional read options; `includeProperties` (WIRE keys) surfaces raw
  values in `tags.extraProperties`, with the same semantics as
  [`readTags()`](#readtags)

#### Returns

Promise resolving to a `FileMetadata` object:

```typescript
interface FileMetadata {
  tags: ExtendedTag; // all metadata, incl. pictures/ratings/lyrics/chapters
  properties: AudioProperties | undefined;
  hasCoverArt: boolean;
  dynamics?: AudioDynamics; // ReplayGain / Apple Sound Check, when present
}
```

#### Example

```typescript
const { tags, properties, hasCoverArt } = await readMetadata("song.mp3");
console.log(tags.title?.[0], properties?.duration, hasCoverArt);
```

### readMediaChecksum()

Checksum an audio file's media content — the bytes that ARE the audio, not the
tags around them — so that a tag edit leaves the digest unchanged, with one
boundary case ([below](#the-source-semantics)). For an already-open handle, the
Full API exposes the same digest as `audioFile.mediaChecksum()`.

```typescript
function readMediaChecksum(
  file: AudioFileInput,
  options?: MediaChecksumOptions,
): Promise<MediaChecksum>;
```

#### Parameters

- `file`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`
- `options`: `MediaChecksumOptions` — `{ basis?: "encoded" | "pcm" }`, defaulting
  to `"encoded"`

#### Returns

Promise resolving to a `MediaChecksum`: the hex digest, the `algorithm` that
produced it, what it covers (`source`, a `ChecksumSource`), and how many bytes
went into it (`bytesHashed`). `ChecksumAlgorithm` is the name of the digest —
either `"sha256"` or `"md5"`.

##### Encoded vs PCM

| `basis`               | `algorithm` | `source`                | What the digest covers                                                                                          | `bytesHashed`            |
| --------------------- | ----------- | ----------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `"encoded"` (default) | `"sha256"`  | `"audio-payload"`       | the encoded media payload, over the ranges the format's walk delimits (MP3, AAC, FLAC, MP4/M4A, WAV)            | the payload's byte count |
| `"encoded"` (default) | `"sha256"`  | `"file"`                | the whole file — a format with no payload rule (Ogg, WMA, …) or a walk that gave up on the bytes it was given   | the file's byte count    |
| `"pcm"`               | `"md5"`     | `"flac-streaminfo-md5"` | FLAC's own STREAMINFO MD5: the digest of the _uncompressed_ stream, read out of the file's first metadata block | `16`                     |

`basis: "pcm"` is FLAC-only and throws `UNSUPPORTED_OPERATION` for any other
format. Everything else is `basis: "encoded"`, the SHA-256 over the media
payload as it is stored.

##### The `source` semantics

The **tag-stability guarantee holds for both digest kinds — every `source`
except `"file"`**: `"audio-payload"` covers the payload ranges the walk derived,
and `"flac-streaminfo-md5"` is a digest of the _uncompressed_ stream rather than
of the container bytes around it, so rewriting tags cannot move either `hex`.
`source: "file"` is the weaker guarantee. One boundary case applies to
`"audio-payload"`: a FLAC stream runs to its ID3v1 location, so an ID3v2 tag
appended after the audio is _inside_ the payload — editing that tag moves `hex`
even though `source` is `"audio-payload"` (`walkFlac`'s rule, pinned by
`tests/media-ranges.test.ts`). Read the field whenever the digest is used as a
fingerprint:

- `"audio-payload"` — the encoded payload. `bytesHashed` is the payload's length:
  the file minus the tags and container structure around it. That is the strong
  guarantee — a tag edit cannot move `hex`, because the edited bytes are not in
  the digest. The appended-ID3v2 case above is its only exception.
- `"file"` — the whole file, when the payload could not be delimited. The weaker
  guarantee is reported rather than hidden: a tag edit DOES move this hash, and
  `bytesHashed` is the file's length.
- `"flac-streaminfo-md5"` — FLAC's recorded digest of the uncompressed stream,
  not a digest computed from the encoded bytes. It is not a general fingerprint
  (nothing else can produce it), and it verifies the stream rather than the
  container. Being a digest of the stream, it carries the same tag-stability: a
  tag edit cannot move `hex`.

##### Which container shapes get which `source`

`source` is per file, not per format: the walk decides, and a shape it cannot
vouch for falls back. Which shape your file is in is therefore what the label
tells you:

| Format and shapes                                                               | `source`        | In the digest                                                                                                                                                                                                                                                                              | Falls back to `source: "file"` when                                                                                                                           |
| ------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MP3 / AAC**                                                                   | `audio-payload` | the frames, first to last. Ahead of them, ID3v2.3/.4 (plain, extended header, unsynchronised) is skipped; behind them, Lyrics3v2, ID3v1 and APEv2 are trimmed. The Xing/Info encoder-header frame is **inside** — a re-mux that rewrites it moves `hex` without changing the decoded audio | the walk finds no first frame within 64 KiB of the scan start (an APEv2 tag larger than that in front of the audio), or no frames it can vouch for after that |
| **MP4 / M4A**                                                                   | `audio-payload` | the contents of every non-empty top-level `mdat`, in file order. Layout atoms are outside: a `free` atom before the first `mdat`, a `moov` at EOF, and the `moof` headers of a fragmented file — whose `mdat`s are included in file order like any other                                   | an atom size is malformed or oversized, bytes are left that no atom accounts for, or there is no non-empty `mdat`                                             |
| **FLAC**                                                                        | `audio-payload` | the frames between the end of the metadata block chain (STREAMINFO, Vorbis comments, padding, seektable) and an appended ID3v1/APEv2 tail. **Boundary:** an ID3v2 tag appended after the audio is _inside_ the payload, so editing it moves `hex`                                          | there is no `fLaC` marker, or the block chain's declared extent leaves no audio bytes                                                                         |
| **WAV**                                                                         | `audio-payload` | every non-empty `data` chunk's contents. Every other chunk — `bext`, `iXML`, `LIST`-INFO, an embedded ID3v2 — is outside, whether it sits before or after `data`                                                                                                                           | the file is not `RIFF`/`WAVE`, or a chunk's declared size reaches past the buffer (a truncated file)                                                          |
| **Ogg, AIFF, Matroska, WavPack, Opus**                                          | `file`          | the whole file; no payload rule exists for these containers yet                                                                                                                                                                                                                            | always                                                                                                                                                        |
| **RF64 / BW64**                                                                 | `file`          | the whole file, by decision: its chunk sizes are `0xFFFFFFFF` and the real values live in `ds64`                                                                                                                                                                                           | always (the `RIFF` magic is deliberately not accepted)                                                                                                        |
| **MPEG audio carrying no tag at all** (for example ffmpeg's `mp2`)              | `audio-payload` | the whole file — there is no tag for the walk to exclude, so `hex` equals `sha256(file)` while the label stays the stronger one. Expected, not a bug                                                                                                                                       | —                                                                                                                                                             |
| **An input TagLib cannot read** (a zero-byte input, junk bytes, a missing path) | —               | nothing is reported: the call throws, with the class the input earns and no `source` — but see the path caveat below                                                                                                                                                                       | —                                                                                                                                                             |

For `source: "file"` the digest is tag-sensitive by definition: a tag edit
legitimately moves `hex`, and `bytesHashed` is the whole file. The "tag edits do
not move the digest" promise is a promise about `"audio-payload"` only.

An input TagLib cannot read fails by content, and for everything that is simply
nothing it fails the same way whatever the input form and whichever backend: a
zero-length input or junk bytes throw `INVALID_FORMAT`, a path that is not
there throws `FILE_NOT_FOUND`, and none of them reports a `source`.

**A path (or a File/NamedAudioInput name) carries a filename hint; an anonymous
buffer has none.** Both backends use the same native selector, which weighs the
evidence. Anchored content wins outright: container magic at the header
position (after any ID3v2 tag; Ogg's probe is not yet anchored, taglib-mfmy.19), a TrueAudio header whose checksum holds, or an
IT, S3M or XM parse that validates. So an MP4 that merely contains `fLaC`, a WAV
whose INFO text contains `MAC `, a WAV named `.mp3`, and a module titled `ID3`
or `TTA1` all open as what they are. Below that, the filename's format wins when
TagLib's own probe for it agrees (a `.mod` name takes the bytes only when a
tracker signature is recognized or no MPEG stream is detected, so an MP3 named
`.mod` stays MP3). Then comes a MOD whose signature at offset 1080 names a
tracker, whose patterns fit in the file, and whose bytes TagLib does not detect
as MPEG; then TagLib's own unanchored probes; then MPEG; then extension
admission, which requires audio evidence. When anchored evidence is tied, the
extension breaks the tie; an anonymous buffer that is a valid file of two
formats throws `AMBIGUOUS_FORMAT`, whose message names the
remedy, opening it as `{ name, data }`. A partial save and the handle it
settles keep the class chosen at open. A
named input whose bytes the selector reads _something_ out of can still answer
a digest where the identical anonymous bytes throw: upstream's corrupt
`garbage.mp3` answers `source: "audio-payload"` by path and throws as a buffer,
and a junk file named `.mpc` answers `source: "file"` by path. The set measured
in this repository's and upstream's corpora is pinned by
`PATH_ACCEPTS_WHILE_BUFFER_REFUSES` in `tests/checksum-input-contract.test.ts`,
and property-yielding junk in general behaves this way. Read "the call throws" as
a promise about zero-length, unrecognizable and missing inputs — not as "no
corrupt file on disk can answer a digest".

A path _is_ refused for being nothing at all: zero-byte files are refused whatever
the extension, and a non-tracker extension-admitted parse must have read audio
evidence, so `empty.mp3` and a junk `.mp3` are refused exactly as the same bytes
are as a buffer. A structurally identified container is admitted even with zero measured
audio properties (a metadata-only MP4 whose trailing `moov` lies past the first
4 KiB, say), and a file whose head is unreadable but whose audio TagLib does read
(an MP3 behind a large APEv2 tag, say) still opens.

<!-- Walk trace (rows above): src/taglib/media-ranges.ts — `walkMpeg` (ID3v2 skip,
     64 KiB MPEG_SCAN_LIMIT, trailing-tag trim), `walkMp4` (per-mdat),
     `walkFlac` (block chain + trailing-tag trim), `walkWav` (per-data-chunk),
     and `mediaRanges`' dispatch, whose default is the `file` fallback. Shape
     pins: tests/media-checksum-corpus.test.ts; the FLAC boundary is also pinned
     by tests/media-ranges.test.ts. The last row is `TagLib.open`'s error
     surface — one contract for every input form and both backends, pinned by
     tests/checksum-input-contract.test.ts. -->

#### Example

```typescript
import { readMediaChecksum } from "taglib-wasm/simple";

const sum = await readMediaChecksum("song.mp3");
console.log(sum.algorithm, sum.source, sum.bytesHashed, sum.hex);
// "sha256" "audio-payload" 84867 "4ecbb458…"
// 84867 of the file's 85226 bytes: the tag region is not in the digest.

// FLAC's own digest of the uncompressed stream:
const pcm = await readMediaChecksum("song.flac", { basis: "pcm" });
// { source: "flac-streaminfo-md5", algorithm: "md5", bytesHashed: 16 }
```

A partial load does not weaken the digest: a `File` big enough for `TagLib.open`
to window its header and footer is still checked as the file it came from, not
as the partial window bytes.

### getTagLib()

Get the shared, lazily-initialized `TagLib` instance that the Simple API uses
internally. Use this to drop down to the [Full API](#full-api) without managing
your own instance. The instance is created on first call and cached.

```typescript
function getTagLib(): Promise<TagLib>;
```

#### Returns

Promise resolving to the cached [`TagLib`](#taglib-class) instance.

#### Example

```typescript
const taglib = await getTagLib();
using file = await taglib.open("song.mp3");
console.log(file.tag().title);
```

### setBufferMode()

Pin the backend used by the Simple API and reset its cached instance. By default
the Simple API auto-detects the best backend; call `setBufferMode(true)` before
any Simple API call to force the Emscripten (buffer) backend, or
`setBufferMode(false)` to restore auto-detection.

```typescript
function setBufferMode(enabled: boolean): void;
```

#### Parameters

- `enabled`: `true` to force the Emscripten backend; `false` to restore
  auto-detection

### Batch Processing

The Simple API includes high-performance batch processing functions for
efficiently handling multiple files. These functions reuse a single TagLib
instance and support configurable concurrency.

#### BatchOptions

Configuration options for batch operations:

```typescript
interface BatchOptions {
  /** Number of files to process concurrently, 1 or more (default: 4) */
  concurrency?: number;
  /** Continue processing on errors (default: true) */
  continueOnError?: boolean;
  /**
   * Called as each input finishes, in completion order (not input order; the
   * returned `items` array is always in input order).
   */
  onProgress?: (processed: number, total: number, currentFile: string) => void;
  /** AbortSignal to cancel the batch operation between chunks */
  signal?: AbortSignal;
  /**
   * Raw WIRE keys (e.g. "CATALOGNUMBER") to surface per item under
   * `extraProperties`, for keys outside the modeled typed set. The PropertyMap
   * is already fetched per file, so this costs no extra opens. Absent keys are
   * omitted, not empty arrays.
   */
  includeProperties?: string[];
}
```

#### BatchResult

Result structure for batch operations:

```typescript
type BatchItem<T> =
  | { status: "ok"; path: string; data: T }
  | { status: "error"; path: string; error: TagLibError };

interface BatchResult<T> {
  /** Results for each file (check status to discriminate) */
  items: BatchItem<T>[];
  /** Total processing time in milliseconds */
  duration: number;
}
```

### readTagsBatch()

Read tags from multiple files efficiently.

```typescript
function readTagsBatch(
  files: AudioFileInput[],
  options?: BatchOptions,
): Promise<BatchResult<ExtendedTag>>;
```

#### Example

```typescript
const files = ["song1.mp3", "song2.mp3", "song3.mp3"];
const result = await readTagsBatch(files, {
  concurrency: 8,
  onProgress: (processed, total) => {
    console.log(`${processed}/${total} files processed`);
  },
});

// Process results
for (const item of result.items) {
  if (item.status === "ok") {
    console.log(`${item.path}: ${item.data.artist} - ${item.data.title}`);
  } else {
    console.error(`Failed to process ${item.path}: ${item.error.message}`);
  }
}

console.log(`Completed in ${result.duration}ms`);
```

### readPropertiesBatch()

Read audio properties from multiple files efficiently.

```typescript
function readPropertiesBatch(
  files: AudioFileInput[],
  options?: BatchOptions,
): Promise<BatchResult<AudioProperties | undefined>>;
```

#### Example

```typescript
const result = await readPropertiesBatch(files, { concurrency: 4 });

for (const item of result.items) {
  if (item.status === "ok" && item.data) {
    console.log(
      `${item.path}: ${item.data.duration}s, ${item.data.bitrate}kbps`,
    );
  }
}
```

### readMetadataBatch()

Read tags, audio properties, cover art presence, and audio dynamics data from
multiple files in a single operation. This is the most efficient method for
getting complete metadata.

```typescript
function readMetadataBatch(
  files: AudioFileInput[],
  options?: BatchOptions,
): Promise<
  BatchResult<{
    tags: ExtendedTag;
    properties: AudioProperties | undefined;
    hasCoverArt: boolean;
    dynamics?: {
      replayGainTrackGain?: string;
      replayGainTrackPeak?: string;
      replayGainAlbumGain?: string;
      replayGainAlbumPeak?: string;
      appleSoundCheck?: string;
    };
  }>
>;
```

#### Example

```typescript
const result = await readMetadataBatch(files, {
  concurrency: 8,
  onProgress: (processed, total, file) => {
    console.log(`Processing ${file}: ${processed}/${total}`);
  },
});

for (const item of result.items) {
  if (item.status === "ok") {
    console.log(`${item.path}:`);
    console.log(`  Artist: ${item.data.tags.artist?.[0]}`);
    console.log(`  Title: ${item.data.tags.title?.[0]}`);
    console.log(`  Duration: ${item.data.properties?.duration}s`);
    console.log(`  Bitrate: ${item.data.properties?.bitrate}kbps`);
    console.log(`  Has cover art: ${item.data.hasCoverArt}`);

    if (item.data.dynamics?.replayGainTrackGain) {
      console.log(`  ReplayGain: ${item.data.dynamics.replayGainTrackGain}`);
    }
    if (item.data.dynamics?.appleSoundCheck) {
      console.log(`  Sound Check: detected`);
    }
  }
}
```

## Folder API

The Folder API provides batch operations for processing multiple audio files in
directories. This API is ideal for building music library managers, duplicate
finders, and batch metadata editors.

::: tip The folder API requires filesystem access and is only available in
Node.js, Bun and Deno environments. :::

### Import

```typescript
import { findDuplicates, scanFolder } from "taglib-wasm";
// Batch writes: import { writeTagsBatch } from "taglib-wasm/simple" —
// replaces the removed updateFolderTags.
```

### scanFolder()

Scan a directory for audio files and read their metadata.

```typescript
function scanFolder(
  folderPath: string,
  options?: FolderScanOptions,
): Promise<FolderScanResult>;
```

#### Example

```typescript
const result = await scanFolder("/music", {
  recursive: true,
  onProgress: (processed, total, file) => {
    console.log(`Processing ${processed}/${total}: ${file}`);
  },
});

const okItems = result.items.filter((i) => i.status === "ok");
console.log(`Found ${result.items.length} files`);
console.log(`Processed ${okItems.length} successfully`);
```

### writeTagsBatch()

Update metadata for multiple files in batch — the single batch-write convention
(replaces the removed `updateFolderTags`). Import from `taglib-wasm/simple`.

```typescript
function writeTagsBatch(
  updates: Array<{
    path: string;
    tags?: Partial<TagInput>; // typed merge
    properties?: Record<string, string[]>; // raw WIRE-key map ([] removes)
  }>,
  options?: BatchOptions & PropertyWriteOptions,
): Promise<BatchResult<TagWriteResult>>;
```

Each item with the status `ok` has `data.notStored`: the fields that this file
cannot hold, typed ones first. With `{ strict: true }`, such a file is left as it
is, and its item is an error with the code `PROPERTY_NOT_STORED`. `data.leftOut` has the
[fields of the audio](#fields-of-the-audio) of another file.

Each update is applied in one save through TagLib's `PropertyMap`
(`setProperties`), merging the typed `tags` and raw `properties` channels. Raw entries
count as the later ones when both name a field (see
[`setProperties()`](#setproperties)). A
file may appear more than once, also under several names: its entries apply in
input order, each on top of the one before, whatever the `concurrency`. If
another program changes the file in between, the next entry fails and that change
is kept. With `continueOnError: false`, no entry starts after a failure, and the
call rejects once those that had started have ended. Results are in input order; `onProgress` is called as
each input completes (completion order).
On MP4 a tag update changes only the atoms of the fields it names: a typed or
binary freeform atom (for example an Apple-mean integer `BARCODE`) survives
every property write and clear, and only the exact-item methods
(`removeMP4Item()`, `setMP4FreeformItems()`) remove it. See
[Differences from TagLib](../concepts/differences-from-taglib.md#mp4-a-property-write-rewrites-atoms-the-property-map-cannot-represent).

#### Example

```typescript
import { writeTagsBatch } from "taglib-wasm/simple";

const result = await writeTagsBatch(
  [
    { path: "/music/song1.mp3", tags: { artist: "New Artist" } },
    {
      path: "/music/song2.mp3",
      tags: { album: "New Album" },
      properties: { BARCODE: ["LC1234"], COMPILATION: [] },
    },
  ],
  { concurrency: 8 },
);

for (const item of result.items) {
  if (item.status === "error") console.error(item.path, item.error);
  else if (item.data.notStored.length > 0)
    console.warn(item.path, "cannot hold", item.data.notStored);
}
```

Mutator-callback variant `editTagsBatch()` — opens each file, applies
`mutator(audioFile, path)`, saves:

```typescript
function editTagsBatch(
  files: string[],
  mutator: (audioFile: AudioFile, path: string) => unknown,
  options?: BatchOptions,
): Promise<BatchResult<void>>;
```

#### Parameters

- `files`: Paths on disk to open, mutate, and save in place
- `mutator`: Called once per file with the open `AudioFile` and the `path` it
  was opened from. It may be async; changes are saved once it has finished. The pair is
  a per-invocation contract, so a precomputed per-path plan needs no order
  coupling (a one-argument mutator keeps working)
- `options`: `BatchOptions`, as for `readTagsBatch()`

#### Returns

Promise with per-file `ok`/`error` items in input order plus `duration`. What
[`setProperties()`](#setproperties) could not store is for the mutator to look at.

### findDuplicates()

Find duplicate audio files based on metadata criteria.

```typescript
function findDuplicates(
  folderPath: string,
  options?: FolderScanOptions,
): Promise<DuplicateGroup[]>;
```

#### Example

```typescript
const duplicates = await findDuplicates("/music");
for (const group of duplicates) {
  console.log(`Found ${group.files.length} copies:`, group.criteria);
}

// Custom criteria
const albumDuplicates = await findDuplicates("/music", {
  criteria: ["album", "artist"],
});
```

### exportFolderMetadata()

Export folder metadata to a JSON file.

```typescript
function exportFolderMetadata(
  folderPath: string,
  outputPath: string,
  options?: FolderScanOptions,
): Promise<void>;
```

For complete documentation, see the [Folder API Reference](/api/folder-api).

## Full API

The Full API provides full control over audio metadata with advanced features.

### TagLib Class

Main entry point for the Full API.

#### TagLib.initialize()

Initialize the TagLib WebAssembly module.

```typescript
static async initialize(options?: {
  wasmBinary?: ArrayBuffer | Uint8Array;
  wasmModule?: WebAssembly.Module;
  wasmUrl?: string;
  forceWasmType?: "wasi" | "emscripten";
  disableOptimizations?: boolean;
}): Promise<TagLib>
```

##### Parameters

- `options` (optional): Configuration for loading the WASM module
  - `wasmBinary`: Pre-loaded WASM binary (for offline usage)
  - `wasmModule`: Precompiled Wasm module (Emscripten only; for a host that
    blocks runtime compilation and a build tool that does not know the package's
    `workerd` condition)
  - `wasmUrl`: Custom WASM URL
  - `forceWasmType`: Explicitly select `"wasi"` or `"emscripten"` backend
  - `disableOptimizations`: Disable runtime optimizations

##### Example

```typescript
import { TagLib } from "taglib-wasm";

// Default initialization (auto-detects best backend)
const taglib = await TagLib.initialize();

// With pre-loaded WASM binary (for offline usage; selects the Emscripten
// backend, so fetch its artifact, taglib-web.wasm)
const wasmBinary = await fetch("taglib-web.wasm").then((r) => r.arrayBuffer());
const offlineTaglib = await TagLib.initialize({ wasmBinary });

// With custom WASM URL
const cdnTaglib = await TagLib.initialize({ wasmUrl: "/assets/taglib.wasm" });

// A statically imported module, compiled before the program runs. Cloudflare Workers
// need this only where the build tool does not know the `workerd` condition
import taglibWasm from "taglib-wasm/taglib-web.wasm";
const moduleTaglib = await TagLib.initialize({ wasmModule: taglibWasm });

// Force Emscripten backend
const emscriptenTaglib = await TagLib.initialize({
  forceWasmType: "emscripten",
});
```

#### taglib.open()

Open an audio file from various input sources.

```typescript
open(input: string | ArrayBuffer | Uint8Array | File, options?: OpenOptions): Promise<AudioFile>
```

##### Parameters

- `input`: File path (string), audio data (ArrayBuffer/Uint8Array), or File
  object
- `options` (optional): Configuration for opening the file

```typescript
interface OpenOptions {
  partial?: boolean; // Enable partial loading (default: true)
  maxHeaderSize?: number; // Max header size in bytes (default: 1MB)
  maxFooterSize?: number; // Max footer size in bytes (default: 128KB)
}
```

`partial` affects a `File` input and a path opened on the Emscripten backend; a
WASI path open is normally seek-based and ignores it, but a path the WASI guest
cannot resolve directly (for example a POSIX path containing `..` or a
backslash) falls back to host-buffer I/O and can be partially loaded like any
other path open. A partially loaded handle cannot `save()` (`SAVE_REFUSED`)
or `getFileBuffer()` (`INVALID_ARGUMENT`) because only its header and footer windows are
in memory: use `saveToFile()` (in place or to a different destination — the
complete source is re-read and the accepted edits replayed onto a fresh full
handle), or open with `{ partial: false }` when you need the bytes in memory.
Partial loading applies when the metadata is provably inside the windows and
their real positions and file length establish every measurement and trailer:
MP4 (faststart, with the top-level media atom headers observable), FLAC
(metadata chain and any trailer inside the windows), Ogg (all codec header
packets in the header window and a complete final page in the footer), and MPEG
with a Xing/Info/VBRI header declaring frames and size whose first frame chains
to a verified next frame header in the window. A footer window smaller than the
128-byte ID3v1 block falls back to a full load; when the last 128 bytes are
ID3v1, the footer must be at least 160 bytes so an APEv2 footer immediately
before it can be probed. Other files load in full.

##### Returns

Promise resolving to an `AudioFile` instance.

##### Throws

- `INVALID_FORMAT` if the file cannot be parsed as audio, `AMBIGUOUS_FORMAT` if it
  is a valid file of two formats
- `FILE_NOT_FOUND`, `PERMISSION_DENIED`, `PATH_OUTSIDE_SANDBOX` or `IO_FAILED` if a
  path cannot be read

##### Example

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();

// From file path (Node.js/Bun/Deno only)
using file = await taglib.open("song.mp3");

// From buffer
const audioData = await Deno.readFile("song.mp3");
using fileFromBuffer = await taglib.open(audioData);

// From ArrayBuffer
const arrayBuffer = await fetch("song.mp3").then((r) => r.arrayBuffer());
using fileFromArrayBuffer = await taglib.open(arrayBuffer);

// From File object (browsers)
const fileInput = (document.getElementById("file-input") as HTMLInputElement)
  .files![0];
using fileFromInput = await taglib.open(fileInput);

// Partial loading is enabled by default — only headers/footers are read.
// Disable for operations that need the full file buffer:
using fullFile = await taglib.open("song.mp3", { partial: false });
```

#### taglib.updateFile()

Update tags in a file and save changes to disk in one operation. This is a
convenience method that opens, modifies, saves, and closes the file.

```typescript
updateFile(
  path: string,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): Promise<TagWriteResult>
```

##### Parameters

- `path`: File path to update
- `tags`: Object containing tags to update
- `options`: `{ strict: true }`, as for [`applyTagsToFile()`](#applytagstofile)

##### Returns

Promise with `notStored`, the fields that the file cannot hold, and `leftOut`, the
[fields of the audio](#fields-of-the-audio) of another file.

##### Throws

- `TagLibError` if the file cannot be read, or the save fails

##### Example

```typescript
await taglib.updateFile("song.mp3", {
  title: "New Title",
  artist: "New Artist",
});
```

#### taglib.edit()

Open, modify, and save an audio file in a single operation. The callback
receives an `AudioFile` for full access to tags, properties, and cover art.

Has two overloads depending on the input type:

**File path overload** -- edits the file in place on disk:

```typescript
edit(path: string, fn: (file: AudioFile) => void | Promise<void>): Promise<void>
```

**Buffer overload** -- returns the modified audio data:

```typescript
edit(
  input: Uint8Array | ArrayBuffer | File | NamedAudioInput,
  fn: (file: AudioFile) => void | Promise<void>,
): Promise<Uint8Array<ArrayBuffer>>
```

##### Parameters

- `input`: File path (string) for in-place editing, or audio data
  (Uint8Array/ArrayBuffer/File) for buffer-based editing
- `fn`: Callback that receives an `AudioFile` instance. Make your modifications
  inside this callback. The file is automatically saved and disposed after the
  callback returns.

##### Returns

- **File path input**: `Promise<void>` -- changes are saved to disk
- **Buffer input**: `Promise<Uint8Array<ArrayBuffer>>` -- returns the modified audio data

##### Example

```typescript
// Edit a file on disk (in place)
await taglib.edit("song.mp3", (file) => {
  file.tag().setTitle("New Title").setArtist("New Artist").setYear(2025);
});

// Edit a buffer and get modified data back
const audioData = await fetch("song.mp3").then((r) => r.arrayBuffer());
const modified = await taglib.edit(new Uint8Array(audioData), (file) => {
  file.tag().setTitle("Updated Title");
  file.setProperties({ albumArtist: ["Various Artists"] });
});
await Deno.writeFile("song-modified.mp3", modified);

// Async callbacks are supported
await taglib.edit("song.flac", async (file) => {
  const coverArt = await fetch("cover.jpg").then((r) => r.arrayBuffer());
  file.addPicture({
    mimeType: "image/jpeg",
    data: new Uint8Array(coverArt),
    type: "Cover (front)",
  });
});
```

#### taglib.copyWithTags()

Create a copy of a file with updated tags. Reads the source file, applies the
specified tags, and saves to a new destination path.

```typescript
copyWithTags(
  sourcePath: string,
  destPath: string,
  tags: Partial<TagInput>,
  options?: PropertyWriteOptions,
): Promise<TagWriteResult>
```

##### Parameters

- `sourcePath`: Path to the source audio file
- `destPath`: Path where the copy will be saved
- `tags`: Tags to set on the copy (type `Partial<TagInput>`)
- `options`: `{ strict: true }` throws, and writes no copy, when the copy cannot
  store one of the fields

##### Returns

Promise with `notStored`, the fields that the copy cannot hold, and `leftOut`, the
[fields of the audio](#fields-of-the-audio) of another file.

##### Example

```typescript
// Create a tagged copy
await taglib.copyWithTags("original.mp3", "copy.mp3", {
  title: "Copy of Original",
  artist: "Same Artist",
  comment: "This is a copy",
});

// Save a tagged copy (audio bytes are copied as-is; no transcoding)
await taglib.copyWithTags("master.flac", "archive/master.flac", {
  comment: "Archived copy",
});
```

#### taglib.version()

Get the TagLib version.

```typescript
version(): string
```

Returns version string (e.g., "2.1.0")

### AudioFile Class

Represents an open audio file with methods to read and write metadata. AudioFile
implements `Symbol.dispose`, enabling automatic cleanup with the `using`
keyword:

```typescript
using file = await taglib.open("song.mp3");
// file is automatically disposed when it goes out of scope
```

#### Validation Methods

##### isValid()

Check if the file was loaded successfully.

```typescript
isValid(): boolean
```

##### getFormat()

Get the audio file format.

```typescript
getFormat(): FileType
```

Returns the detected file type:

```typescript
type FileType =
  | "MP3"
  | "AAC" // ADTS / raw AAC stream
  | "MP4"
  | "FLAC"
  | "OGG"
  | "OPUS"
  | "WAV"
  | "AIFF"
  | "ASF"
  | "APE"
  | "DSF"
  | "DSDIFF"
  | "WV"
  | "MPC"
  | "TTA"
  | "SHN"
  | "MOD"
  | "S3M"
  | "IT"
  | "XM"
  | "OggFLAC"
  | "SPEEX"
  | "MATROSKA"
  | "unknown";
```

#### Property Methods

##### audioProperties()

Get audio properties (duration, bitrate, sample rate, etc.).

```typescript
audioProperties(): AudioProperties | undefined
```

Returns `AudioProperties` object or `undefined` if unavailable:

```typescript
interface AudioProperties {
  readonly duration: number; // Duration in seconds
  readonly bitrate: number; // Bitrate in kb/s
  readonly sampleRate: number; // Sample rate in Hz
  readonly channels: number; // Number of audio channels
  readonly bitsPerSample: number; // 0 if not applicable or unknown
  readonly codec: AudioCodec; // Audio codec (e.g., "AAC", "ALAC", "MP3", "FLAC", "PCM")
  readonly containerFormat: ContainerFormat; // Container format (e.g., "MP4", "OGG", "MP3", "FLAC")
  readonly isLossless: boolean; // True for lossless/uncompressed formats

  // Format-specific extras, absent when not meaningful for the format
  readonly durationMs?: number; // Duration in milliseconds (more precise than `duration`)
  readonly codecId?: string; // MP4/M4A only — raw sample-entry four-CC ("mp4a", "alac", "ec-3", "fLaC")
  readonly mpegVersion?: number; // MPEG version (1, 2, 2.5, or 4 for ADTS; MP3/ADTS only)
  readonly mpegLayer?: number; // MPEG layer (1, 2, or 3; 0 for ADTS)
  readonly isEncrypted?: boolean; // DRM-encrypted (when the format reports it; MP4/ASF always)
  readonly formatVersion?: number; // Format-specific version number (APE, WavPack, TTA, …)
  readonly bitrateMode?: BitrateMode; // Bitrate mode (MP3 only)
  readonly outputGainDb?: number; // OpusHead output gain in decibels (Opus only)
  readonly mpeg?: MpegAudioProperties; // Xing/Info/VBRI + LAME extension (MPEG only)
}
```

For MP3/ADTS AAC streams, `mpeg` carries the first frame's Xing/Info/VBRI
header and, when present, the LAME extension:

```typescript
interface MpegAudioProperties {
  readonly header: "xing" | "info" | "vbri";
  readonly totalFrames?: number;
  readonly totalBytes?: number;
  readonly tocPresent: boolean;
  readonly vbrScale?: number;
  readonly lame?: LameExtension;
}

interface LameExtension {
  readonly encoder: string; // e.g. "LAME3.100"
  readonly revision: number;
  readonly vbrMethod: number;
  readonly lowpassHz: number;
  readonly peak?: number;
  readonly trackGainDb?: number;
  readonly albumGainDb?: number;
  readonly encodingFlags: number;
  readonly athType: number;
  readonly bitrateKbps: number;
  readonly encoderDelay: number;
  readonly encoderPadding: number;
  readonly sourceSampleFrequency: number;
  readonly unwiseSettingUsed: boolean;
  readonly stereoMode: number;
  readonly noiseShaping: number;
  readonly mp3Gain: number;
  readonly surroundInfo: number;
  readonly preset: number;
  readonly musicLength: number;
  readonly musicCrc: number;
  readonly headerCrc: number;
}
```

LAME's stream-embedded ReplayGain is separate from tag-level `REPLAYGAIN_*`
properties; the tag values are not merged into `mpeg`. The raw bitfields
(`encodingFlags`, `athType`, `sourceSampleFrequency`, `stereoMode`,
`noiseShaping`, `surroundInfo`) follow the
[LAME tag specification](http://gabriel.mp3-tech.org/mp3infotag.html). `mpeg`
is absent for streams without a recognized header and for non-MPEG containers.

When the file is narrowed to a specific format (`file.isFormat("OPUS")`), extra
format-specific fields appear. For Opus, that is `outputGainDb` — the OpusHead
output gain in decibels (RFC 7845). Players apply it unconditionally; it is
separate from, and stacks with, ReplayGain / R128 tags, and is almost always
`0`. See [`TypedAudioProperties`](#typedaudioproperties) for the full per-format
map.

##### tag()

Get the tag object for reading/writing basic metadata.

```typescript
tag(): MutableTag
```

Returns a `MutableTag` object with getters and setters for metadata fields. The
scalar getters return TagLib's raw scalar values — an empty string or `0` when
absent; `date` is `undefined` when absent:

```typescript
interface MutableTag {
  // Read properties (readonly)
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly comment: string;
  readonly genre: string;
  readonly year: number; // 0 when absent
  readonly date: string | undefined; // Full release date (e.g. "1975-10-31"), the lossless companion to `year`. Same underlying tag at higher precision.
  readonly track: number; // 0 when absent

  // Write methods (chainable)
  setTitle(value: string): MutableTag;
  setArtist(value: string): MutableTag;
  setAlbum(value: string): MutableTag;
  setComment(value: string): MutableTag;
  setGenre(value: string): MutableTag;
  setYear(value: number): MutableTag; // DATE; 0 clears. Removes any legacy YEAR copy.
  setDate(value: string): MutableTag; // The full release date (DATE); `year` reads its leading number. "" clears. Removes any legacy YEAR copy.
  setTrack(value: number, total?: number): MutableTag; // TRACKNUMBER: "n/total" with a positive total; without one the file's total is kept, and a 0 total drops it. A 0 track clears. Removes any legacy TRACKNUM copy.
}
```

##### Example

```typescript
const tag = file.tag();
console.log(tag.title); // Read
tag.setTitle("New Title").setArtist("New Artist"); // Write (chainable)
```

The scalar accessors are a view of `properties()`. Each getter reads the same
projection, and each setter is a property edit of its field: `TITLE`, `ARTIST`, `ALBUM`,
`COMMENT`, `GENRE`, `DATE` (for `setYear` and `setDate`) or `TRACKNUMBER`.
The year and track setters also remove the field's legacy copy (`YEAR`,
`TRACKNUM`), and a read falls back to it when the main key is absent.
`comment` is the plain comment: on ID3v2 the comment frame without a
description (never iTunes' Sound Check data), on Xiph the `COMMENT` field
(`DESCRIPTION` is a separate property). Reading a field and writing it back
changes nothing: when the read joined several values or narrowed a date or
track (`"1986-03-25"` reads as `1986`, `"A1"` as `0`), the write leaves the
stored value alone. A `year` is the date's first four digits, or fewer when
nothing follows them (`"199?"` names no year), and ID3v1 gets the same one.
`date` falls back to a legacy `YEAR` as `year` does. An empty string or a `0`
year or track clears the field, unless that is what the field already reads
(a `TRACKNUMBER` of `"A1"` reads `0`, so `setTrack(0)` leaves it); use
`removeProperty()` to clear it then. The text setters take strings only and throw
`INVALID_ARGUMENT` for anything else.
Use `properties()`, `getProperty()`, and `setProperties()` for the array view.

A field holding several values reads as one string joined with `" / "`
(`"Alice / Bob"`). That is TagLib's own convention: its `Tag::joinTagValues()`
joins values this way for ID3v2, Vorbis, APE and WMA. TagLib's MP4 getters
alone use `", "`; TagLib-Wasm keeps TagLib's general convention for every
format, so the same values read the same way in any container. The separator
exists only in this string: values are never stored joined, and
`properties()` and `getProperty()` return them as an array.

Every setter returns the same `MutableTag`, so writes can be chained. `save()` is
not part of the chain: it is the terminal operation on the open `AudioFile`.

Because a setter is a property edit, it updates every copy of the field the
file holds (an MP3's ID3v2, APEv2 and ID3v1 tags; a freeform MP4 twin of a
standard atom; a raw WMA attribute named after the field) and leaves every
other field as it is (see
[Files with multiple tags](../concepts/files-with-multiple-tags.md)). `setTrack(value, total)` with a positive total writes
`value/total`.

#### Property Map Methods

##### properties()

Get every property that has a text value as a key-value map, standard and
format-specific ones. No list is empty, and neither is any value. A field that is
empty, encrypted or not text doesn't appear; for MP3, use
[`getId3v2Frames()`](#getid3v2frames) to find it.

```typescript
properties(): PropertyMap
```

Returns:

```typescript
type PropertyMap =
  // Modeled keys (from PROPERTIES) are optional and autocompleted
  { [K in PropertyKey]?: string[] } & { [key: string]: string[] | undefined };
```

##### setProperties()

Merge a partial PropertyMap into the file's live TagLib property map: keys in
the map are replaced, keys it omits are left unchanged in their existing native
spelling, and an empty array or string removes a key. A field with one value can
be given as a string: `{ title: "New" }` is `{ title: ["New"] }`. Anything else,
such as a number, throws `INVALID_ARGUMENT` before anything changes. For the projected PropertyMap, an
edited field also replaces or removes the other ASCII-uppercased alias spellings
that resolve to the same canonical key (for example `ALBUM ARTIST` for
`albumArtist`). Only the named keys change, in every tag of the file that
holds them, each through its own TagLib API (see
[Differences from TagLib](../concepts/differences-from-taglib.md#property-writes-an-edit-to-one-field-rewrites-every-tag)).
On MP4 an existing atom keeps its spelling (`iTunNORM`), its other case
spellings are removed, and a typed or binary freeform atom (an Apple-mean
integer `BARCODE`) survives every property write and clear; use
`removeMP4Item()` / `setMP4FreeformItems()` to remove one. The same applies to
`setProperty()` and `removeProperty()`.

When one map names a field under two spellings, the later entry wins, so
`{ ...file.properties(), UPC: ["2"] }` sets the barcode. An empty entry does
not erase a value given under an alias, such as `"ALBUM ARTIST"` beside `albumArtist`.
Names that differ only in form, such as `title` and `TITLE`, count as one spelling, so a
later empty entry removes the value.

A value containing an embedded NUL throws `INVALID_ARGUMENT` before anything
changes, as in every method that writes text: no tag can store one. Write
several values as separate list entries.

Not every format has a place for every field. `setProperties()` writes what the
file can hold and returns the keys it cannot in `notStored`, as you wrote them: a MOD file has
no artist, and the BPM of an MP4 file is a whole number up to 32767. Such a
field keeps the value it had. One of which only a part fits, such as the first of
two titles, is written that far, and is in the list too. The list is empty when everything
is stored.
A removal is never in it. `setProperty()` and `tag()` do not report this.

What a file says about its own audio, such as `appleGaplessInfo`, belongs to that audio:
with the value of another file, players can cut the sound. So a map does not
write the [fields of the audio](#fields-of-the-audio). The file keeps what it has, and
`leftOut` names each field for which the map has another value, so
`copy.setProperties(source.properties())` is safe for audio that was encoded anew. To write
such a value, name the field: `file.setProperty("appleGaplessInfo", value)`.

```typescript
const { notStored } = file.setProperties({ artist: ["Ann"], bpm: ["70000"] });
if (notStored.length > 0) console.warn("Not in the file:", notStored);
```

A map does not say which file it is from. So to bring back a file's own values after you
changed or removed them, write what is in `leftOut` by name. These fields normally have one
value. `setProperty()` writes one, so this brings back only the first if a file has several:

```typescript
const before = file.properties();
file.setProperties({ title: "New", appleGaplessInfo: [] });

const { leftOut } = file.setProperties(before);
for (const key of leftOut) file.setProperty(key, before[key]?.[0] ?? "");
```

With `{ strict: true }`, a key that would be in `notStored` throws a `TagLibError`
with the code `PROPERTY_NOT_STORED` instead (`details.keys`, `details.format`),
and nothing is written.

```typescript
setProperties(properties: PropertyInput, options?: PropertyWriteOptions): TagWriteResult

interface TagWriteResult {
  notStored: string[];
  leftOut: string[];
}

interface PropertyWriteOptions {
  strict?: boolean;
}
```

##### getProperty()

Get all values for a property key. Tag reads are arrays of raw strings
(taglib-sip2) — `undefined` means there is no text value, as in `properties()`;
use `?.[0]` for the first value. Boolean/numeric interpretation lives on `ExtendedTag` /
`readExtendedTag()`, not on this raw PropertyMap getter. The scalar convenience
lives in the typed accessors (`tag().title`).

```typescript
getProperty(key: string): string[] | undefined
```

##### setProperty()

Set a single property value; an empty value removes the field. Uses the same
alias-aware, case-folded field identity as `setProperties()` (exact public
camelCase keys first; `year` maps to DATE while raw `YEAR` stays distinct, except
on APE, Musepack and WavPack, where
[a raw `YEAR` is stored only when there is no date](../concepts/differences-from-taglib.md#ape-musepack-wavpack-a-year-write-replaces-the-full-date)),
with the same scope on MP4 (mapped binary atoms are addressed with
`setMP4Item()` / `setMP4FreeformItems()`, and also with the direct native
Tag setters listed under [`tag()`](#tag)).
A typed boolean value (for example `compilation`) is converted to the canonical
`"1"`/`"0"` wire string before dispatch on both backends.

```typescript
setProperty(key: string, value: string): void
```

##### removeProperty()

Remove a single property by key. Equivalent to `setProperty(key, "")` — the
empty-string clearing contract, made explicit (taglib-qyw2): an empty write
removes the property from the projected PropertyMap on save on both backends.
It leaves a typed or binary MP4 freeform atom alone (use `removeMP4Item()` there). In `setProperties()`, an
empty array, an empty string and `[""]` are removal too.

```typescript
removeProperty(key: string): void
```

##### Example

```typescript
// Get all properties (keys are camelCase)
const props = file.properties();
console.log(props.albumArtist);

// Set properties (values are string arrays)
file.setProperties({
  albumArtist: ["Various Artists"],
  composer: ["Composer Name"],
  bpm: ["120"],
});

// Single property access (getProperty/setProperty also accept ALL_CAPS keys)
const albumArtist = file.getProperty("albumArtist")?.[0];
file.setProperty("albumArtist", "New Album Artist");
```

#### Picture/Cover Art Methods

##### getPictures()

Get all pictures/cover art from the audio file.

```typescript
getPictures(): PictureList
```

Returns an array of `Picture` objects, with their data as `Uint8Array<ArrayBuffer>`:

```typescript
interface Picture<Data extends Uint8Array = Uint8Array> {
  readonly mimeType: string;
  readonly data: Data;
  readonly type: PictureType;
  readonly description?: string;
}

// An array of `Picture<Uint8Array<ArrayBuffer>>` that also takes any `Picture`
type PictureList = OpenList<Picture<Uint8Array<ArrayBuffer>>, Picture>;
```

The image data goes into `new Blob([picture.data])` as it is. You can add pictures of your own
to the list, with their data in any `Uint8Array`, and give it to `setPictures()`. (`OpenList<Item, Given>` is an
array of `Item` that also takes any `Given`.) What you add
has the type `Uint8Array<ArrayBuffer>` when you read it back, also if it is on a
`SharedArrayBuffer`. A copy, such as `filter()` or `[...pictures]`, takes only
`Uint8Array<ArrayBuffer>`. Name its type to add others:

```typescript
const pictures: Picture[] = [...file.getPictures(), backCover];
```

##### setPictures()

Set pictures/cover art in the audio file (replaces all existing).

```typescript
setPictures(pictures: Picture[]): void
```

A replacement or removal also takes pictures that cannot be read, which `getPictures()`
does not show; `addPicture()` keeps them.

An empty list clears pictures on every format. A non-empty list throws
`UNSUPPORTED_OPERATION` on formats with no picture-capable tag (MOD, S3M, XM,
IT, SHN) before either backend sees the write.

##### addPicture()

Add a single picture to the audio file.

```typescript
addPicture(picture: Picture): void
```

Throws `UNSUPPORTED_OPERATION` on the same formats. APEv2 (APE, WavPack, MPC)
keeps one front and one back picture; other types share the front slot, and
extras are discarded. Adding a FrontCover replaces the front slot; a BackCover
or other type fills its slot only when empty and is discarded when occupied —
see the [cover-art guide](/guide/cover-art).

##### removePictures()

Remove all pictures from the audio file.

```typescript
removePictures(): void
```

##### Example

```typescript
// Get cover art
const pictures = file.getPictures();
if (pictures.length > 0) {
  console.log(`Found ${pictures.length} pictures`);
  const cover = pictures[0];
  console.log(`MIME type: ${cover.mimeType}`);
}

// Add new cover art
const imageData = await fetch("cover.jpg").then((r) => r.arrayBuffer());
file.addPicture({
  mimeType: "image/jpeg",
  data: new Uint8Array(imageData),
  type: "Cover (front)",
  description: "Album cover",
});
```

#### Chapter Methods

##### getChapters()

Get all chapter markers, ordered by start time. Returns `[]` if the file has
none.

```typescript
getChapters(): Chapter[]
```

```typescript
interface Chapter {
  startTimeMs: number; // Chapter start, ms from the start of the file
  endTimeMs?: number; // Explicit for ID3v2 CHAP; inferred for MP4
  title?: string;
  id?: string; // ID3v2 CHAP element ID; undefined for MP4 chapters
  source?: "id3" | "nero" | "quicktime";
}
```

Chapter timestamps must be finite numbers: non-finite values (`NaN`,
`Infinity`) are rejected with `INVALID_ARGUMENT` before ordering or end-time
inference. Finite values round to the nearest integer millisecond and clamp to 0.
The bound is selected from the requested destination before ordering and
end-time inference: ID3v2 CHAP (MP3/AAC) and MP4 QuickTime (`"quicktime"`
default, and the `"both"` intersection) cap at 4,294,967,295 ms (unsigned
32-bit milliseconds); Nero `chpl` caps at 922,337,203,685,477 ms (signed 64-bit
100-nanosecond units). Chapter titles and IDs cannot contain an embedded NUL; a
rejected list leaves the existing chapters and their timestamps
untouched.

Chapters are read from ID3v2 `CHAP` frames (MP3) or, for MP4, a QuickTime
chapter track (preferred when present) or a Nero `chpl` atom. `endTimeMs` is
inferred for MP4 chapters as the next chapter's start time, or the track
duration (`audioProperties().durationMs`) for the last chapter.

##### setChapters()

Replace all chapter markers in the file.

```typescript
setChapters(chapters: Chapter[], options?: SetChaptersOptions): void

interface SetChaptersOptions {
  // MP4 only. "quicktime" (default) writes a QuickTime chapter track;
  // "nero" writes a Nero `chpl` atom (max 255 chapters); "both" writes both.
  // The structure(s) not selected are removed.
  mp4ChapterStyle?: "quicktime" | "nero" | "both";
}
```

MP3 (ID3v2 CHAP), ADTS/raw AAC and MP4 are supported; other formats throw
`UNSUPPORTED_OPERATION`. `setChapters([])` clears all chapters. For MP3 and
ADTS/raw AAC, an omitted `endTimeMs` is filled from the next chapter's start,
and from the track duration for the last chapter. MP4 writers serialize only the
title and start time. Timestamps are rounded to the nearest integer millisecond,
clamped to 0, and bounded by the requested writer (ID3v2 CHAP and MP4
QuickTime/`"both"`: 4,294,967,295 ms; Nero `chpl`: 922,337,203,685,477 ms);
non-finite timestamps reject the whole write before ordering/inference. Call
`save()` to persist.

```typescript
const file = await taglib.open("audiobook.m4b");
for (const ch of file.getChapters()) {
  console.log(`${ch.startTimeMs}ms ${ch.title} (${ch.source})`);
}
file.setChapters(
  [
    { startTimeMs: 0, title: "Intro" },
    { startTimeMs: 95_000, title: "Chapter 1" },
  ],
  { mp4ChapterStyle: "both" },
);
file.save();
```

#### Synchronized Frame Methods (MP3 / ADTS AAC)

Typed ID3v2 synchronized lyrics (SYLT) and event timing codes (ETCO). Neither
frame is a text property, and both are MP3/ADTS AAC only — every other format
throws `UNSUPPORTED_OPERATION`. Raw payloads remain reachable through
`getId3v2Frames("SYLT")` / `getId3v2Frames("ETCO")`. `timeMs` values are
rounded to the nearest integer and clamped to 0 on write.

##### getSynchronizedLyrics()

One entry per SYLT frame, in file order.

```typescript
getSynchronizedLyrics(): SynchronizedLyrics[]

interface SynchronizedLyrics {
  language: string; // ISO-639-2, e.g. "eng"
  description?: string; // omitted when empty
  type?: SyltType; // TagLib normalizes unrecognized values to "other"
  timestampFormat?: SynchronizedTimestampFormat; // omitted when unknown
  lines: SynchronizedLyricsLine[];
}

interface SynchronizedLyricsLine {
  timeMs: number;
  text: string;
}

type SyltType =
  | "other"
  | "lyrics"
  | "textTranscription"
  | "movement"
  | "events"
  | "chord"
  | "trivia"
  | "webpageUrls"
  | "imageUrls";

type SynchronizedTimestampFormat = "ms" | "mpegFrames";
```

##### setSynchronizedLyrics()

Replace every SYLT frame; `[]` clears them. Call `save()` to persist.

```typescript
setSynchronizedLyrics(lyrics: SynchronizedLyrics[]): void
```

##### getEventTimingCodes()

The tag's ETCO frame, or `null` when absent.

```typescript
getEventTimingCodes(): EventTimingCodes | null

interface EventTimingCodes {
  timestampFormat?: SynchronizedTimestampFormat; // omitted when unknown
  events: EventTimingCode[];
}

interface EventTimingCode {
  timeMs: number;
  type: EtcoEventType | number; // numeric for custom/unknown codes
}
```

`EtcoEventType` covers the predefined ID3v2 events (`"padding"` through
`"audioFileEnds"`). The `0xE0`–`0xEF` user range and unrecognized codes read
back as numbers and round-trip numerically.

##### setEventTimingCodes()

Replace the ETCO frame; `null` removes it. Call `save()` to persist.

```typescript
setEventTimingCodes(codes: EventTimingCodes | null): void
```

```typescript
file.setSynchronizedLyrics([
  {
    language: "eng",
    type: "lyrics",
    timestampFormat: "ms",
    lines: [
      { timeMs: 0, text: "First line" },
      { timeMs: 1_500, text: "Second line" },
    ],
  },
]);
file.setEventTimingCodes({
  timestampFormat: "ms",
  events: [
    { timeMs: 0, type: "introStart" },
    { timeMs: 2_000, type: "audioEnd" },
  ],
});
file.save();
```

#### BWF / Broadcast Metadata Methods (WAV and FLAC only)

##### getBext()

Parsed BWF `bext` (Broadcast Audio Extension, EBU Tech 3285) chunk, or
`undefined` if the file has none / the chunk is too short to parse.

```typescript
getBext(): BroadcastAudioExtension | undefined
```

```typescript
interface BroadcastAudioExtension {
  description: string; // ≤ 256 bytes on write
  originator: string; // ≤ 32 bytes
  originatorReference: string; // ≤ 32 bytes
  originationDate: string; // "YYYY-MM-DD"
  originationTime: string; // "HH:MM:SS"
  timeReferenceSamples: bigint; // samples since midnight
  version: number; // 0 | 1 | 2
  umid?: string; // hex; present when version ≥ 1
  loudnessValueDb?: number; // present when version ≥ 2 (LUFS)
  loudnessRangeDb?: number; // LU
  maxTruePeakLevelDbtp?: number; // dBTP
  maxMomentaryLoudnessDb?: number; // LUFS
  maxShortTermLoudnessDb?: number; // LUFS
  codingHistory: string; // CR/LF-delimited text
}
```

##### setBext()

Encode and write a `bext` chunk. Throws `UNSUPPORTED_OPERATION` for
non-WAV/FLAC files. `version` defaults to 2 when any loudness field is present;
over-long string fields are truncated to their widths and loudness values are
clamped.

```typescript
setBext(bext: BroadcastAudioExtension): void
```

##### getBextData() / setBextData()

Raw `bext` chunk bytes — an escape hatch for vendor extensions or malformed
chunks. `getBextData()` returns `undefined` if absent; `setBextData(null)`
removes the chunk.

```typescript
getBextData(): Uint8Array<ArrayBuffer> | undefined
setBextData(data: Uint8Array | null): void
```

##### getIxml() / setIxml()

Raw iXML chunk as a string (passed through verbatim — not parsed).
`setIxml(null)` removes the chunk.

```typescript
getIxml(): string | undefined
setIxml(data: string | null): void
```

The v2 loudness fields are EBU R128-style integrated-loudness measurements and
are distinct from ReplayGain tags. The `bwf.decodeBext` / `bwf.encodeBext`
functions are also exported from the package root for working with raw `bext`
bytes without a file handle.

```typescript
const file = await taglib.open("recording.wav");
const bext = file.getBext();
if (bext) console.log(bext.description, bext.codingHistory);
file.setBext({
  ...bext!,
  description: "Updated",
  version: 2,
  loudnessValueDb: -16,
});
file.setIxml("<BWFXML>…</BWFXML>");
file.save();
```

#### Raw ID3v2 Frame Methods

Escape hatch for reading/writing raw ID3v2 frame bodies by frame ID — for vendor
or unmodeled frames (`RGAD`, `NCON`, `SYTC`, custom `TXXX`, …) that have no
dedicated `AudioFile` method. Available on every format with an ID3v2 tag:
MP3, ADTS AAC, FLAC, WAV, AIFF, DSF, DSDIFF, TrueAudio; other formats throw `UNSUPPORTED_OPERATION`. An
encrypted or grouped frame of an ID3v2.4 tag keeps its bytes. When it would have to be
written anew, as when the tag changes version, `save()` throws `SAVE_REFUSED`. The
message names the frame and says what helps. In an MP3 or AAC file, that is mostly a save
in the version that the file has, such as `save({ id3v2Version: 3 })`, which keeps the frame.

##### getId3v2Frames()

Get every frame with the given ID (or, with no argument, every frame in the
tag).

```typescript
getId3v2Frames(id?: string): Id3v2FrameList
```

##### setId3v2Frames()

Replace ALL frames carrying `id` with the given bodies. An empty array removes
them all.

```typescript
setId3v2Frames(id: string, data: Uint8Array[]): void
```

##### removeId3v2Frames()

Remove every frame with this ID: `removeId3v2Frames("TXXX")` removes all custom text
fields. A frame inside a chapter goes only with its `CHAP` frame. Equivalent to
`setId3v2Frames(id, [])`.

```typescript
removeId3v2Frames(id: string): void
```

`data` is the frame body without the 10-byte header — the caller owns the body
encoding. Frames are built with TagLib's frame factory: an ID TagLib models
(`TIT2`, `COMM`, `APIC`, …) becomes that real frame type, so typed getters see
the value immediately and a save renders it through TagLib (the bytes may be
normalized, but a comment, a web address and some others that TagLib reads only in part
keep them); an unmodeled ID (`RGAD`, `NCON`, `SYTC`, …) stays an unknown frame
and its bytes round-trip verbatim. Raw reads report the live tag's current
frames, including typed edits made before save. Raw and typed writes operate on
the same live TagLib tag, so for the same frame ID the later write wins.
`setId3v2Frames()` replaces every frame with that ID (an empty array removes
them); `removeId3v2Frames()` is the same as `setId3v2Frames(id, [])`.
`Id3v2Frame.flags` exists for forward compatibility and is not filled in on read. A
save keeps the flags of untouched ID3v2.4 frames. Frames with compression or
encryption flags are not supported for write.

```typescript
const file = await taglib.open("song.mp3");
const frames = file.getId3v2Frames("TXXX");
file.setId3v2Frames("RGAD", [rgadBody]);
file.removeId3v2Frames("NCON");
file.save();
```

#### MP4-Specific Methods

##### isMP4()

Check if this is an MP4/M4A file.

```typescript
isMP4(): boolean
```

##### getMP4Item()

Get an MP4-specific metadata item.

```typescript
getMP4Item(key: string): string | undefined
```

Reads the exact atom. A `----:mean:name` key is answered from the freeform
atom itself, never from the property map, and a standard 4CC answers only when
that exact atom is on the file — a `----:com.apple.iTunes:TRACKNUMBER`
freeform twin does not answer `trkn`. Pending writes are visible before save:
an item value reads back as written, a standard atom's value is rendered like
a fresh read (`trkn` `"07/09"` reads `"7/9"`, `disk` `"5/0"` reads `"5"`,
`cpil` `"true"` reads `"0"`), and a removal reads `undefined`.

##### Parameters

- `key`: a 4-character MP4 atom name (four Latin-1 bytes, for example `©grp`)
  or a `----:mean:name` freeform key (for example
  `----:com.apple.iTunes:iTunNORM`; mean and name must be non-empty and contain
  no `:`). Other keys read as `undefined`.

##### Throws

- `UNSUPPORTED_OPERATION` if not an MP4 file
- `INVALID_ARGUMENT` for `covr`, `stem`, `chpl`, or `gnre` (`covr`/`stem` use the
  picture API, `chpl` uses `getChapters()`, and `gnre` is the legacy numeric
  genre atom — use the property `genre` API instead)

##### setMP4Item()

Set an MP4-specific metadata item.

```typescript
setMP4Item(key: string, value: string): void
```

##### Parameters

- `key`: a 4-character MP4 atom name (four Latin-1 bytes) or a
  `----:mean:name` freeform key (mean and name non-empty, neither containing
  `:`). An atom with no property mapping (for example `abcd`) is written as
  that atom on both backends; a bare key that is neither form is rejected.
  `covr`, `stem`, `chpl`, and `gnre` are rejected; `rtng` is the advisory
  byte, an integer 0–255 (an empty value removes it).
- `value`: Item value (at most 1 MiB); an empty string removes the atom. Each
  call changes exactly the atom it names through TagLib's item API. A property
  write keeps the spelling of an atom that is there, and gives a new one its
  usual spelling.

##### Throws

- `UNSUPPORTED_OPERATION` if not an MP4 file
- `INVALID_ARGUMENT` if the key is neither a 4-character atom name nor a well-formed
  `----:mean:name` freeform key, for `covr`, `stem`, `chpl`, or `gnre`, for an `rtng` value
  that is not an integer 0–255, or for an ill-formed UTF-16 key/value

##### removeMP4Item()

Remove an MP4-specific metadata item.

```typescript
removeMP4Item(key: string): void
```

Removes exactly the atom named. Other atoms are left alone. `covr`, `stem`,
`chpl`, and `gnre` are rejected; `rtng` removes the advisory byte.

##### Parameters

- `key`: a 4-character MP4 atom name (four Latin-1 bytes) or a well-formed
  `----:mean:name` freeform key to remove

##### Throws

- `UNSUPPORTED_OPERATION` if not an MP4 file
- `INVALID_ARGUMENT` if the key is neither form, and for `covr`, `stem`, `chpl`, or
  `gnre`

##### Example

```typescript
if (file.isMP4()) {
  // Get Apple Sound Check data
  const soundCheck = file.getMP4Item("----:com.apple.iTunes:iTunNORM");

  // Set custom metadata
  file.setMP4Item("----:com.apple.iTunes:MyCustomField", "Custom Value");

  // Remove metadata
  file.removeMP4Item("----:com.apple.iTunes:UnwantedField");
}
```

`getMP4Item()`, `setMP4Item()` and `removeMP4Item()` address the exact atom they
name through TagLib's item API. `properties()`/`setProperties()` use TagLib's
PropertyMap: a write keeps the spelling of an atom that is there, and gives a new one
its usual spelling. Use the exact-atom methods for an atom name of your own.

##### getMP4FreeformItems()

Read every MP4 freeform (`----:mean:name`) item with its AtomDataType and raw
value. This is the lossless path for binary freeform atoms (for example an
Acoustid fingerprint) that `properties()` would coerce to text. The list has `iTunSMPB`,
the gapless information, too: leave it out when you write the list to other audio.

```typescript
getMP4FreeformItems(): MP4FreeformItemList

interface MP4FreeformItem<Data extends Uint8Array = Uint8Array> {
  mean: string;
  name: string;
  type:
    | "implicit"
    | "utf8"
    | "utf16"
    | "jpeg"
    | "png"
    | "integer"
    | "bmp"
    | "undefined"
    | "other";
  typeCode?: number; // present for "other"
  value: string | number | Data;
}

// An array of `MP4FreeformItem<Uint8Array<ArrayBuffer>>` that also takes any `MP4FreeformItem`
type MP4FreeformItemList = OpenList<MP4FreeformItem<Uint8Array<ArrayBuffer>>, MP4FreeformItem>;
```

The `type` field is the `MP4FreeformType` union shown above; `value` is a
string for `utf8`, a number for a 4-byte `integer`, and raw bytes for every
other type (including `utf16` and `implicit`, which are not self-describing).
One item is returned per data value, so a multi-value atom repeats
`mean`/`name`.

Two normalizations keep a getter's output writable back. An untyped binary
atom (AtomDataType 255 with bytes) reads as `"implicit"`, which is the type the
save persists; writing `"undefined"` is accepted and round-trips as
`"implicit"`. An `integer` atom whose payload is not 4 bytes reads as
`"other"` carrying its raw `typeCode` and bytes, because the typed `integer`
shape is int32-only.

##### Throws

- `UNSUPPORTED_OPERATION` if this is not an MP4 file

##### setMP4FreeformItems()

Replace every representable freeform item. The native collector excludes
freeform atoms with an empty or colon-bearing `mean`/`name`, so those are
neither read nor replaced. Entries with the same `mean`, `name`, and `type`
are grouped into one atom; an empty array clears every representable freeform
item. Standard MP4 atoms are unaffected. A single atom cannot mix types; a
mixed list throws `INVALID_ARGUMENT`. Each encoded value is limited to 1 MiB; a
larger value rejects the whole list before any atom changes.

The write is an ordered diff over the representable list: only atoms whose
values changed are written, and each write names its exact `mean`/`name` atom;
other representable atoms (including foreign means and typed atoms) are left
alone. Unrepresentable native atoms (empty/colon-bearing components) are
outside the list's view. Typed atoms take part in the list, and a non-empty
item/list write under its own key replaces it.

Property writes and clears use TagLib's `File::setProperties()` with the live
property map. TagLib's MP4 tag erases or replaces the atom mapped from a
property key without distinguishing its item type, so a property clear or
property write can remove or overwrite a binary/typed freeform atom whose atom
name maps to that property key (for example `----:com.apple.iTunes:MOOD` for
`MOOD`). Freeform atoms the PropertyMap does not name (such as foreign means)
are left alone. Because a text-level sweep does not enumerate every binary or
unmapped atom, use `setMP4FreeformItems([])` to clear every representable
freeform item and `removeMP4Item()` for exact atoms.

```typescript
setMP4FreeformItems(items: readonly MP4FreeformItem[]): void
```

```typescript
file.setMP4FreeformItems([
  {
    mean: "com.apple.iTunes",
    name: "Acoustid Fingerprint",
    type: "implicit",
    value: fingerprintBytes, // Uint8Array, byte-exact
  },
  {
    mean: "com.apple.iTunes",
    name: "MyCounter",
    type: "integer",
    value: 42,
  },
]);
```

##### Throws

- `UNSUPPORTED_OPERATION` if not an MP4 file
- `INVALID_ARGUMENT` for an empty/colon-containing mean or name, an out-of-range
  integer, or a value shape that does not match the type

#### AcoustID Integration

AcoustID data is read and written through `getProperty()` / `setProperty()`:

```typescript
// Fingerprint
file.setProperty("acoustidFingerprint", fingerprint);
file.getProperty("acoustidFingerprint"); // string[] | undefined

// ID
file.setProperty("acoustidId", id);
file.getProperty("acoustidId"); // string[] | undefined
```

#### MusicBrainz Integration

```typescript
// Track ID
file.setProperty("musicbrainzTrackId", id);
file.getProperty("musicbrainzTrackId"); // string[] | undefined

// Release ID
file.setProperty("musicbrainzReleaseId", id);
file.getProperty("musicbrainzReleaseId"); // string[] | undefined

// Artist ID
file.setProperty("musicbrainzArtistId", id);
file.getProperty("musicbrainzArtistId"); // string[] | undefined
```

#### Volume Normalization

##### ReplayGain

```typescript
// Track gain/peak
file.setProperty("replayGainTrackGain", gain);
file.getProperty("replayGainTrackGain"); // string[] | undefined
file.setProperty("replayGainTrackPeak", peak);
file.getProperty("replayGainTrackPeak"); // string[] | undefined

// Album gain/peak
file.setProperty("replayGainAlbumGain", gain);
file.getProperty("replayGainAlbumGain"); // string[] | undefined
file.setProperty("replayGainAlbumPeak", peak);
file.getProperty("replayGainAlbumPeak"); // string[] | undefined
```

##### Apple Sound Check and gapless playback

Apple's programs keep both under names of their own, `iTunNORM` and `iTunSMPB`: in a
freeform atom of an MP4 file, and in a comment of an ID3v2 tag (MP3, AAC, AIFF, WAV).
TagLib-Wasm reads and writes them there. An older `TXXX` frame with that name is read
too. Writing another value moves the field to the comment and removes that frame. Writing
the value that the file already shows changes nothing, so to move an unchanged value,
call `removeProperty()` first.

```typescript
file.setProperty("appleSoundCheck", iTunNORM); // volume
file.getProperty("appleSoundCheck"); // string[] | undefined

file.setProperty("appleGaplessInfo", iTunSMPB); // silence to skip, for this audio only
file.getProperty("appleGaplessInfo"); // string[] | undefined
```

A Sound Check value is ten numbers in hex, each with eight digits and a space in front,
**the first one too**. Without that first space, macOS doesn't read the value.
TagLib-Wasm stores the text as you give it, so don't trim it:

```typescript
const iTunNORM =
  " 00000745 000006EB 00007497 00006D1A 00024CA8 00024CA8 00007FFF 00007FFF 00024CA8 00024CA8";
```

#### File Operations

##### save()

Save changes to the in-memory buffer; a handle opened from a path saves in
place (on either backend).

```typescript
save(options?: SaveOptions): true
```

Returns `true`, or throws: `SAVE_REFUSED` when nothing was written and the file can
still be used, as for a partially loaded handle (open with `{ partial: false }` or use
`saveToFile()`), a code of the category `file` when the file is as it was and the open file
still has your edits, and `SAVE_FAILED` when the save failed in another way. The file must
be reopened then, and it can be half written. Calling `save()` while any `saveToFile()` is in flight throws.

`SaveOptions` is MP3/ID3-only and is ignored for other formats:

- `id3v2Version?: 3 | 4` — version written for MP3 files. An edit writes `4`, the
  recommended version, unless you ask for `3`. Giving it converts the tag even
  without an edit. v2.3
  output uses that version's frames: TDRC becomes TYER+TDAT+TIME, TDOR becomes
  TORY, TIPL/TMCL become IPLS, and UTF-8 text becomes UTF-16. Text those frames
  cannot hold, such as the date `1986-03` or a mood, is
  [kept in a custom frame](../concepts/differences-from-taglib.md#mp3-an-id3v23-save-cuts-dates-and-genres-and-drops-mood);
  v2.4-only frames that are not text are dropped.
- `id3v1?: "write" | "keep" | "remove"` — without it, an edit updates the ID3v1
  tag of a file that has one, and none is made. `"write"` writes one, made from
  ID3v2 where the file has none; a field ID3v1 already has stays. `"keep"` leaves
  the ID3v1 tag as it is on disk. `"remove"` deletes it, and what only it holds
  moves to ID3v2. The values are exported as the `Id3v1SaveMode` type.

A save without an edit keeps the file's bytes, unless `id3v2Version`, `"write"` or
`"remove"` asks for a change.

**Note**: For a buffer or `File` input this modifies the in-memory
representation only; write the buffer to disk or use `saveToFile()`. A handle
opened from a path (on either backend) writes that file directly.

##### saveToFile()

Save the modified audio file directly to disk.

```typescript
saveToFile(path?: string, options?: SaveOptions): Promise<void>
```

##### Parameters

- `path` (optional): File path where the audio file will be saved. If not
  provided, saves to the original file path (if available).
- `options` (optional): MP3/ID3 save controls — see `SaveOptions` under
  `save()`; ignored for other formats.

An existing file is changed where it is, so it keeps its permissions, dates, links and
other attributes; a new one gets the permissions of any new file. A save to another path
leaves the source untouched. A file that was opened in part is read whole, and the
accepted edits are made again on that. Only what differs from the file is written, so a save
without an edit leaves the file and its time alone. After a save that the disk refused, the
next one writes the whole file.

A save returns once the disk has the data, so it does not report success for data that a
full disk or a network drive refused. Only a file system that cannot tell, such as a WebDAV
drive in Deno on macOS, is not asked. In Bun on macOS, the data can still be in the memory of
the drive, which matters only for a power cut right after the save.

What makes the file longer is written first. If the disk is full, the save fails with
`IO_FAILED` and the file is as it was. After that, a failure of the system throws
`SAVE_FAILED`, and like a crash or a power cut it can leave the file half written. That
includes a full disk where a copy of the file shares its blocks, as Finder’s Duplicate makes
on APFS: there, also what stays in place needs space. To be safe from all that, save to a new
path, rename that file yourself and reopen it.

If another program changed or replaced the file since it was opened, or the target since
`saveToFile()` was called, the save throws `FILE_CHANGED` and writes nothing. It sees this by
the size and the time of the file, so not where another program or thread leaves both as they
were. A save through another open file of the same thread is always seen. A symbolic
link is followed; one to a file that does not exist throws `FILE_NOT_FOUND`.

After a code of the category `file`, such as `PERMISSION_DENIED` or `IO_FAILED`, the target
is as it was and the open file still has your edits: try again, or save to another path. If
the open file or its file on disk may be half done, `isValid()` is `false`, and later saves
throw `HANDLE_INVALIDATED` until you reopen it.
Overlapping `saveToFile()` calls apply in call order, also to one file.

##### Example

```typescript
using file = await taglib.open("song.mp3");
file.tag().setTitle("New Title").setArtist("New Artist");
await file.saveToFile("song-updated.mp3");
```

##### getFileBuffer()

Get the current file data as a buffer, including any modifications. Call this
after save() to get the updated file data.

```typescript
getFileBuffer(): Uint8Array<ArrayBuffer>
```

Returns the complete audio file with any modifications. Every call returns an
independent copy: mutating the returned `Uint8Array` or transferring its
`ArrayBuffer` does not alter the handle's private generation, later readbacks,
or `mediaChecksum()`.

###### Throws

- `INVALID_ARGUMENT` (`partial`): If the file was partially loaded — a `File` larger than
  the header and footer windows on either backend, a path opened on the
  Emscripten backend, or a WASI path that took the host-buffer fallback, when
  the windows establish its metadata, geometry and trailers. Only those windows
  are in memory, so there is no complete file to return. Use `saveToFile()`, or
  open with `{ partial: false }`. A WASI path open in seek-based path mode is
  never partial and reads the file's bytes from disk.
- A code of the category `file`: If the file was opened from a path on the WASI backend
  (path mode) and the data cannot be read back from disk — for example, another
  program changed the file after opening or while it was being read, or
  its identity cannot be established. The buffer is never silently empty on
  failure. Note that when combined with `save()`, the save has already written
  to disk before this read-back — a caught error does not mean the file is
  untouched.

##### dispose()

Clean up resources and free memory.

```typescript
dispose(): void
```

**Tip**: Prefer `using file = await taglib.open(...)` for automatic cleanup.
Call `dispose()` manually only when `using` is not available.

### Types and Interfaces

#### FileType

```typescript
type FileType =
  | "MP3"
  | "AAC" // ADTS / raw AAC stream
  | "MP4"
  | "FLAC"
  | "OGG"
  | "OPUS"
  | "WAV"
  | "AIFF"
  | "ASF"
  | "APE"
  | "DSF"
  | "DSDIFF"
  | "WV"
  | "MPC"
  | "TTA"
  | "SHN"
  | "MOD"
  | "S3M"
  | "IT"
  | "XM"
  | "OggFLAC"
  | "SPEEX"
  | "MATROSKA"
  | "unknown";
```

#### AudioFileInput

Any audio source the library accepts: a path, raw bytes, a browser `File`, or a
named buffer.

```typescript
type AudioFileInput =
  | string
  | Uint8Array
  | ArrayBuffer
  | File
  | NamedAudioInput;
```

#### NamedAudioInput

A buffer paired with a name. The name is the filename hint for format selection
(required to open tracker modules from a buffer) and identifies the input in
batch results.

```typescript
interface NamedAudioInput {
  readonly name: string;
  readonly data: Uint8Array | ArrayBuffer;
}
```

#### TagInput

Input shape for writing tags. A text field accepts a single string or a `string[]`.

```typescript
interface TagInput {
  // Basic fields
  readonly title?: string | string[];
  readonly artist?: string | string[];
  readonly album?: string | string[];
  readonly comment?: string | string[];
  readonly genre?: string | string[];
  readonly year?: number;
  readonly date?: string | string[]; // the full date, such as "1999-05-06"
  readonly track?: number; // 0 removes the track number, and `year: 0` the date
  // Raw track field ("03", "3/12"), which keeps the padding and the "/total" that a
  // number cannot have
  readonly trackNumber?: string | string[];

  // Extended string fields (abbreviated)
  readonly albumArtist?: string | string[];
  readonly composer?: string | string[];
  readonly copyright?: string | string[];
  readonly isrc?: string | string[];
  readonly musicbrainzTrackId?: string | string[];
  readonly replayGainTrackGain?: string | string[];
  readonly appleSoundCheck?: string | string[]; // iTunNORM
  // ...plus sort fields and further MusicBrainz/AcoustID/ReplayGain IDs

  // Extended numeric / boolean fields
  readonly discNumber?: number;
  readonly totalTracks?: number;
  readonly totalDiscs?: number;
  readonly bpm?: number;
  readonly compilation?: boolean;
}
```

`year` and `date` share a property, and so do `track` and `trackNumber`:
[`applyTags()`](#applytags) says which one counts.

`totalTracks` and `totalDiscs` write the `TRACKTOTAL` and `DISCTOTAL`
properties, which are paired with the number: on ID3v2 and MP4 the total lands
in `TRCK`/`TPOS` or `trkn`/`disk`, and elsewhere it is a field of its own, and a
number stored as `"3/12"` becomes `"3"`. When one update gives `trackNumber: "3/12"` and a
different `totalTracks`, the one that differs from the file wins (the total if
both do, and `trackNumber` is then in `notStored`), so a `readTags()` result with one field
changed writes back as intended. Removing the number, as with `track: 0`, also removes a
total that the file stores with it (MP3, MP4), unless the same update gives `totalTracks`. See
[Differences from TagLib](../concepts/differences-from-taglib.md#track-and-disc-totals-a-number-edit-drops-the-total).

#### PictureType

Picture/artwork category, matching the ID3v2 APIC frame codes.

```typescript
type PictureType =
  | "Other"
  | "FileIcon"
  | "OtherFileIcon"
  | "FrontCover"
  | "BackCover"
  | "LeafletPage"
  | "Media"
  | "LeadArtist"
  | "Artist"
  | "Conductor"
  | "Band"
  | "Composer"
  | "Lyricist"
  | "RecordingLocation"
  | "DuringRecording"
  | "DuringPerformance"
  | "MovieScreenCapture"
  | "ColouredFish"
  | "Illustration"
  | "BandLogo"
  | "PublisherLogo";
```

#### UnsyncedLyrics

Lyrics text without timing information, as read/written via `getLyrics()` /
`setLyrics()`.

```typescript
interface UnsyncedLyrics {
  text: string; // full lyrics text
  description?: string; // description or content type
  language?: string; // ISO 639-2 code, e.g. "eng"
}
```

#### Id3v2Frame

A raw ID3v2 frame, as read/written via `getId3v2Frames()` / `setId3v2Frames()` /
`removeId3v2Frames()`.

```typescript
interface Id3v2Frame<Data extends Uint8Array = Uint8Array> {
  id: string; // 4-character frame ID, e.g. "TXXX", "RGAD"
  data: Data; // frame body, without the 10-byte frame header
  flags?: number; // reserved for forward compatibility; never populated today
}

// An array of `Id3v2Frame<Uint8Array<ArrayBuffer>>` that also takes any `Id3v2Frame`
type Id3v2FrameList = OpenList<Id3v2Frame<Uint8Array<ArrayBuffer>>, Id3v2Frame>;
```

#### AudioCodec

The compression format of the audio stream (`AudioProperties.codec`).

```typescript
type AudioCodec =
  | "AAC"
  | "ALAC"
  | "AC-3"
  | "E-AC-3"
  | "DTS"
  | "MP3"
  | "FLAC"
  | "Vorbis"
  | "Opus"
  | "Speex"
  | "PCM"
  | "IEEEFloat"
  | "G.711"
  | "AIFF"
  | "WAV"
  | "WMA"
  | "WMALossless"
  | "APE"
  | "DSD"
  | "WavPack"
  | "MPC"
  | "TTA"
  | "Shorten"
  | "MOD"
  | "S3M"
  | "IT"
  | "XM"
  | "unknown";
```

#### ContainerFormat

The container that stores the audio and metadata
(`AudioProperties.containerFormat`). Distinct from the codec — e.g. an `MP4`
container may hold `AAC` or `ALAC`.

```typescript
type ContainerFormat =
  | "MP3"
  | "ADTS"
  | "MP4"
  | "FLAC"
  | "OGG"
  | "WAV"
  | "AIFF"
  | "ASF"
  | "APE"
  | "DSF"
  | "DSDIFF"
  | "WavPack"
  | "MPC"
  | "TTA"
  | "Shorten"
  | "MOD"
  | "S3M"
  | "IT"
  | "XM"
  | "Matroska"
  | "unknown";
```

#### BitrateControlMode

How bitrate was managed during encoding (MP4/M4A specific). Not to be confused
with `BitrateMode` (`"CBR" | "VBR" | "ABR"`, the MP3 field on
`AudioProperties.bitrateMode`).

```typescript
type BitrateControlMode =
  | "Constant" // fixed bitrate throughout
  | "LongTermAverage" // average bitrate over time
  | "VariableConstrained" // variable within limits
  | "Variable"; // fully variable
```

#### TypedAudioProperties

`AudioProperties` narrowed by file format, promoting format-specific optional
fields to required after an `isFormat()` check (e.g. MP3 gains required
`mpegVersion`/`mpegLayer`).

```typescript
type TypedAudioProperties<F extends FileType> = F extends "MP3"
  ? AudioProperties & {
      readonly mpegVersion: number;
      readonly mpegLayer: number;
    }
  : F extends "MP4" | "ASF"
    ? AudioProperties & { readonly isEncrypted: boolean }
    : F extends "OPUS"
      ? AudioProperties & { readonly outputGainDb: number }
      : AudioProperties;
```

#### TypedAudioFile

An `AudioFile` narrowed to a specific format, so `getProperty`/`setProperty`
only accept keys valid for that format's tag system. Obtained via
`file.isFormat(format)`.

```typescript
interface TypedAudioFile<F extends FileType> extends Omit<
  AudioFile,
  "getProperty" | "setProperty" | "audioProperties"
> {
  getFormat(): F;
  audioProperties(): TypedAudioProperties<F> | undefined;
  getProperty<K extends FormatPropertyKey<F>>(key: K): string[] | undefined;
  setProperty<K extends FormatPropertyKey<F>>(
    key: K,
    value: PropertyValue<K>,
  ): void;
}
```

#### LoadTagLibOptions

Options passed to `TagLib.initialize()` to control how the Wasm module loads.

```typescript
interface LoadTagLibOptions {
  wasmBinary?: ArrayBuffer | Uint8Array; // pre-loaded Wasm binary
  wasmModule?: WebAssembly.Module; // precompiled module
  wasmUrl?: string; // custom Wasm URL/path
  forceWasmType?: "wasi" | "emscripten"; // force a backend
  disableOptimizations?: boolean; // default false
}
```

`wasmBinary` and `wasmModule` are Emscripten-only: supplying either selects the
Emscripten backend in auto mode, and combining it with `forceWasmType: "wasi"`
throws — the WASI backend loads from a filesystem path or URL, so use `wasmUrl`
with it. `wasmModule` takes precedence over `wasmBinary` and `wasmUrl`. In Cloudflare
Workers, which reject runtime Wasm compilation, the package gives its own module
when you name no source. When a `forceWasmType` choice fails to load,
initialization throws rather than silently serving the other backend.

#### TagLibErrorCode

The `code` of a `TagLibError`: what happened, named for what to do about it. Each code
belongs to one `TagLibErrorCategory`. See
[Error Handling](/concepts/error-handling) for what each one means.

```typescript
type TagLibErrorCategory =
  | "input" // skip or report this file
  | "file" // check the path or permissions; reopen after another program's change
  | "save" // the save was not completed; the code says whether anything was written
  | "handle" // reopen the file
  | "argument" // the calling code is wrong
  | "runtime" // this environment cannot do it
  | "internal"; // a defect in TagLib-Wasm: please report it

type TagLibErrorCode =
  | "INVALID_FORMAT" // input
  | "AMBIGUOUS_FORMAT"
  | "PROPERTY_NOT_STORED"
  | "UNSUPPORTED_OPERATION"
  | "FILE_NOT_FOUND" // file
  | "PERMISSION_DENIED"
  | "PATH_OUTSIDE_SANDBOX"
  | "FILE_CHANGED"
  | "IO_FAILED"
  | "SAVE_REFUSED" // save
  | "SAVE_FAILED"
  | "HANDLE_DISPOSED" // handle
  | "HANDLE_INVALIDATED"
  | "INVALID_ARGUMENT" // argument
  | "INITIALIZATION" // runtime
  | "ENVIRONMENT"
  | "OUT_OF_MEMORY"
  | "INTERNAL"; // internal
```

#### isTagLibError()

```typescript
function isTagLibError<C extends TagLibErrorCode>(
  error: unknown,
  ...codes: C[]
): error is TagLibErrorOf<C>;
```

Whether `error` is an error of TagLib-Wasm and, with codes given, has one of them. Every
entry point exports it. Use it rather than `instanceof`, which does not recognize an
error of another browser bundle, an iframe or a Worker.

`TagLibErrorOf<C>` is a `TagLibError` with the code `C` and that code's `details`, as
`TagLibErrorDetails` lists them:

| Code                    | `details`                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `INVALID_FORMAT`        | `bufferSize?`                                                                                      |
| `PROPERTY_NOT_STORED`   | `keys`, `format`                                                                                   |
| `UNSUPPORTED_OPERATION` | `format`, `supportedFormats`                                                                       |
| `SAVE_REFUSED`          | `reason`, a `SaveRefusal`: `"partial-load"`, `"no-path"`, `"save-in-progress"`, `"unsafe-content"` |
| `INVALID_ARGUMENT`      | `argument`, `received?`                                                                            |

#### TagLibError

```typescript
class TagLibError extends Error {
  readonly code: TagLibErrorCode;
  readonly category: TagLibErrorCategory;
  readonly details: Readonly<Record<string, unknown>>;
  readonly path?: string; // of the file
  readonly operation?: string;
  // `message` and `cause` as on every Error
  toJSON(): SerializedTagLibError;
  static from(value: unknown): TagLibError;
}
```

`postMessage()` and `structuredClone()` keep only the message of an error. To send one to
another thread, post `error.toJSON()`, a `SerializedTagLibError`, and make it an error
there with `TagLibError.from(data)`.

#### TagName

Removed in 2.0.0 — `Tags`, `TagName`, `getAllTagNames()`, and
`isValidTagName()` were deleted (see the [2.0.0 release
notes](https://github.com/CharlesWiltgen/TagLib-Wasm/releases/tag/v2.0.0)).
They were a strict subset of the `PROPERTIES` family; migrate by renaming:
`getAllTagNames()` → `getAllPropertyKeys()`, `isValidTagName(k)` →
`isValidProperty(k)`, `TagName` → `PropertyKey`. See [Tag Name Constants](/api/tag-constants) and §Tag Validation.

#### PropertyMetadata

Descriptive metadata for a single property, returned by `getPropertyMetadata()`.

```typescript
type PropertyMetadata = {
  key: string;
  description: string;
  type: "string" | "number" | "boolean" | "array";
  supportedFormats: readonly string[];
  mappings: Record<
    string,
    string | { frame?: string; atom?: string; description?: string }
  >;
};
```

#### DuplicateGroup

A set of files judged duplicates by `findDuplicates()`, grouped by the matched
criteria.

```typescript
interface DuplicateGroup {
  criteria: Record<string, string>;
  files: AudioFileMetadata[];
}
```

Complex properties (pictures, ratings, lyrics, chapters) are read and written
through their dedicated `AudioFile` methods (`getPictures()`/`setPictures()`,
`getRatings()`/`setRating()`, `getChapters()`/`setChapters()`, `getLyrics()`/
`setLyrics()`). The `COMPLEX_PROPERTIES`/`COMPLEX_PROPERTY_KEY` constant exports
were removed in 2.0.0 (taglib-ivq) — they described a generic accessor pattern
that was never built.

```typescript
// Complex properties use dedicated methods:
const ratings = file.getRatings(); // Rating[]
const pictures = file.getPictures(); // Picture[]
const lyrics = file.getLyrics(); // UnsyncedLyrics[]
const chapters = file.getChapters(); // Chapter[]
```

## Workers API

The Full API and the Simple API work in Cloudflare Workers, without options.
Workers cannot compile Wasm at runtime, so there the package imports its Wasm
file as a module, which Wrangler compiles at upload time.

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();

// Use the same API as in other environments
using file = await taglib.open(audioBuffer);
const tag = file.tag();
console.log(tag.title);
```

See the [Cloudflare Workers guide](/advanced/cloudflare-workers) for the
Wrangler configuration.

## Error Handling

Every error is a [`TagLibError`](#tagliberror) with a [`code`](#tagliberrorcode). See
[Error Handling](/concepts/error-handling) for each code and what to do about it.

```typescript
import { isTagLibError } from "taglib-wasm";

try {
  using file = await taglib.open("song.mp3");
} catch (error) {
  if (isTagLibError(error, "INVALID_FORMAT", "FILE_NOT_FOUND")) {
    console.error(`Skipped ${error.path}: ${error.code}`);
  } else {
    throw error;
  }
}
```

### Best Practices

1. **Use `using` for automatic cleanup**:

   ```typescript
   using file = await taglib.open("song.mp3");
   // ... operations
   // file is automatically disposed when it goes out of scope
   ```

2. **Wrap with try-catch for error reporting**:
   ```typescript
   try {
     using file = await taglib.open("song.mp3");
     // ... operations
   } catch (error) {
     console.error("Error processing file:", error);
   }
   ```

## Tag Constants

TagLib-Wasm provides type-safe tag constants for better IDE support and code
readability:

### Using Tag Constants

The canonical constant object is `PROPERTIES` — every key carries metadata
(description, supported formats, per-format mappings) and `.key` is the ALL_CAPS
wire name. Tag reads are arrays (`properties()` / `getProperty()`), so `?.[0]`
is the first-value idiom:

```typescript
import { PROPERTIES } from "taglib-wasm";

// Read properties using constants (getProperty normalizes the ALL_CAPS
// wire key; the properties() map itself is camelCase-keyed, so index it
// with camelCase strings, not .key)
const title = file.getProperty(PROPERTIES.title.key)?.[0];
const albumArtist = file.getProperty(PROPERTIES.albumArtist.key)?.[0];
const musicBrainzId = file.getProperty(PROPERTIES.musicbrainzArtistId.key)?.[0];

// Write properties using constants
file.setProperties({
  [PROPERTIES.title.key]: ["My Song"],
  [PROPERTIES.albumArtist.key]: ["Various Artists"],
  [PROPERTIES.bpm.key]: ["128"],
  [PROPERTIES.musicbrainzTrackId.key]: ["12345678-90ab-cdef-1234-567890abcdef"],
});
```

### Tag Validation

```typescript
import { getAllPropertyKeys, isValidProperty } from "taglib-wasm";

// Check if a property key is valid (keys are camelCase)
isValidProperty("title"); // true
isValidProperty("INVALID_TAG"); // false

// Get all available property keys
const allKeys = getAllPropertyKeys();
console.log(`Available properties: ${allKeys.length}`);
```

### Available Constants

The `PROPERTIES` object provides typed constants for all standard tag names —
grouped into basic, extended, MusicBrainz, ReplayGain, sorting, and advanced
keys, each with metadata (description, supported formats, per-format mappings).
`getAllPropertyKeys()` / `getPropertiesByFormat()` enumerate them.

See [Tag Name Constants](/api/tag-constants) for the complete reference.

## Memory Management

### Automatic Cleanup

The Simple API automatically manages memory:

```typescript
// Memory is automatically cleaned up
const tags = await readTags("song.mp3");
```

### Automatic Cleanup (Full API)

With the Full API, use `using` for automatic cleanup:

```typescript
using file = await taglib.open("song.mp3");
// ... do work
// file is automatically disposed when it goes out of scope
```

### Memory Configuration

The WebAssembly module automatically configures memory based on your
environment. For most use cases, the default configuration works well.

```typescript
import { TagLib } from "taglib-wasm";

// Default initialization (recommended)
const taglib = await TagLib.initialize();

// With custom WASM URL
const customUrlTaglib = await TagLib.initialize({
  wasmUrl: "/custom/path/taglib.wasm",
});
```

### Memory Usage Guidelines

- Base overhead: 16 MB, reserved when the Wasm module starts
- Per-file overhead: ~2x file size (for processing)
- Recommended initial memory: 16MB for most use cases
- Maximum memory: Set based on largest expected file size × 2

### Preventing Memory Leaks

1. **Use `using` for AudioFile instances (automatic disposal)**
2. **Process files sequentially in memory-constrained environments**
3. **Monitor memory usage in long-running applications**
4. **Use the Simple API when possible (automatic cleanup)**

## Complete Example

```typescript
import { TagLib } from "taglib-wasm";

async function processAudioFile(filePath: string) {
  // Initialize TagLib
  const taglib = await TagLib.initialize();

  // Open file directly from path
  using file = await taglib.open(filePath);

  // Validate
  if (!file.isValid()) {
    throw new Error("Invalid audio file");
  }

  // Read current metadata
  console.log("Current tags:", file.tag());
  console.log("Format:", file.getFormat());
  console.log("Properties:", file.audioProperties());

  // Update metadata (setters chain)
  file
    .tag()
    .setTitle("New Title")
    .setArtist("New Artist")
    .setAlbum("New Album")
    .setYear(2024);

  // Add extended metadata using properties
  file.setProperties({
    albumArtist: ["Various Artists"],
    composer: ["Composer Name"],
    bpm: ["120"],
    replayGainTrackGain: ["-6.5 dB"],
  });

  // Add identifiers
  file.setProperty("acoustidFingerprint", "AQADtMmybfGO8NCN...");
  file.setProperty(
    "musicbrainzTrackId",
    "f4d1b6b8-8c1e-4d9a-9f2a-1234567890ab",
  );

  // Save changes to a new file
  const outputPath = filePath.replace(/\.(\w+)$/, "-modified.$1");
  await file.saveToFile(outputPath);
  console.log("Saved to:", outputPath);

  // file is automatically disposed when it goes out of scope
}

// Usage
await processAudioFile("song.mp3");

// Alternative: Using the simple API
import { applyTagsToFile } from "taglib-wasm";

await applyTagsToFile("song.mp3", {
  title: "New Title",
  artist: "New Artist",
  album: "New Album",
  year: 2024,
});
// File on disk now has updated tags
```
