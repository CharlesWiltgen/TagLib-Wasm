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
  - [createTagLib()](#createtaglib)
  - [loadTagLibModule()](#loadtaglibmodule)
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
[`NamedAudioInput`](#namedaudioinput): a buffer paired with a name, so batch
results can be correlated back to their source.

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

### applyTags()

Apply metadata tags to an audio file and return the modified buffer. The input
file is not modified — a path is read, not written; use
[`applyTagsToFile()`](#applytagstofile) to update a file in place.

Track/disc fields follow the component contract described under
[TagInput](#taginput): `0` and `""` are literal values, an empty list clears,
and a tag-dependent ambiguity surfaces as `MetadataError` with
`details.code === "AMBIGUOUS_VALUE"`.

```typescript
function applyTags(
  input: AudioFileInput,
  tags: Partial<TagInput>,
): Promise<Uint8Array>;
```

#### Parameters

- `input`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`
- `tags`: Object containing tags to apply (partial update supported, type
  `Partial<TagInput>`)

#### Returns

Promise resolving to the modified audio file as Uint8Array.

#### Example

```typescript
import { applyTags } from "taglib-wasm/simple";

// Update specific tags from file path
const modifiedBuffer = await applyTags("song.mp3", {
  title: "New Title",
  artist: "New Artist",
  year: 2024,
});

// Write the modified file
await Deno.writeFile("song-updated.mp3", modifiedBuffer);

// From File object (browsers)
const file = (document.getElementById("file-input") as HTMLInputElement)
  .files![0];
const modifiedBufferFromFile = await applyTags(file, {
  title: "New Title",
  artist: "New Artist",
});
```

### applyTagsToFile()

Update metadata tags in an audio file and save changes to disk.

Track/disc fields follow the same component contract as `applyTags()`: the
numeric fields are property-map components (`File::setProperties` owners, not
a `TagUnion` broadcast — see "Track and disc numbers"), `0` and `""` are
literal values, an empty list clears, and a tag-dependent ambiguity rejects
the save with `MetadataError` and `details.code === "AMBIGUOUS_VALUE"`.

```typescript
function applyTagsToFile(file: string, tags: Partial<TagInput>): Promise<void>;
```

#### Parameters

- `file`: File path as a string (required for disk operations)
- `tags`: Object containing tags to update (partial update supported, type
  `Partial<TagInput>`)

#### Returns

Promise that resolves when the file has been successfully updated on disk.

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
  readonly mpegVersion?: number; // MPEG version (1 or 2, MP3 only)
  readonly mpegLayer?: number; // MPEG layer (1, 2, or 3, MP3 only)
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

Clear the writable metadata — every text property the library can name (the
seven basic fields plus each key `properties()` surfaces) and all embedded
pictures — and return the stripped content. Metadata outside that surface can
survive: a secondary tag's nonbasic item, or a binary/locator record TagLib
cannot represent as a text property. The input file is not modified — a path is
read, not written.

```typescript
function clearTags(file: AudioFileInput): Promise<Uint8Array>;
```

#### Parameters

- `file`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`

#### Returns

Promise resolving to the modified audio file as `Uint8Array`, with the writable
text properties cleared and all pictures removed.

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
or `undefined` if the format cannot be determined.

#### Example

```typescript
const format = await readFormat("song.mp3");
if (format === "FLAC") {
  // lossless-specific handling
}
```

### isValidAudioFile()

Check whether the input is an audio file TagLib can parse. Never throws —
returns `false` on any error, so it is safe to call on untrusted input.

```typescript
function isValidAudioFile(file: AudioFileInput): Promise<boolean>;
```

#### Parameters

- `file`: An [`AudioFileInput`](#audiofileinput) — file path (string), audio
  data (Uint8Array/ArrayBuffer), browser `File`, or `NamedAudioInput`

#### Returns

Promise resolving to `true` if the file is valid and recognized by TagLib,
`false` otherwise.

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

`basis: "pcm"` is FLAC-only and throws `UnsupportedFormatError` for any other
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
zero-length input or junk bytes throw `InvalidFormatError`, a path that is not
there throws `FileOperationError`, and none of them reports a `source`.

**One asymmetry survives — on WASI only; Emscripten reads a path as a buffer, so the
two forms agree there — and it is the one to guard against treating a digest as
evidence.** A **buffer** (`Uint8Array`, `ArrayBuffer`, `File`) is refused by
content. A **path** is opened first, and its file class is chosen by extension —
so a path whose bytes the parse reads _something_ out of can still answer a
digest where the identical bytes as a buffer throw. Upstream's corrupt
`garbage.mp3` answers `source: "audio-payload"` by path and throws as a buffer,
and a junk file named `.mpc` answers `source: "file"` by path; the set measured in
this repository's and upstream's corpora is pinned by
`PATH_ACCEPTS_WHILE_BUFFER_REFUSES` in `tests/checksum-input-contract.test.ts`,
and property-yielding junk in general behaves this way. Read "the call throws" as
a promise about zero-length, unrecognizable and missing inputs — not as "no
corrupt file on disk can answer a digest".

What a path _is_ refused for is being nothing at all: the parse must have read an
audio property, or the head must be content a detector recognises. So `empty.mp3`
and a junk `.mp3` are refused whatever the extension says, exactly as the same
bytes are as a buffer, and a file whose head is unreadable but whose audio TagLib
does read (an MP3 behind a large APEv2 tag, say) still opens.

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
to splice a header+footer window is still checked as the file it came from, not
as the window image.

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
instance and support configurable concurrency, providing 10-20x performance
improvements over sequential processing.

#### BatchOptions

Configuration options for batch operations:

```typescript
interface BatchOptions {
  /** Number of files to process concurrently (default: 4) */
  concurrency?: number;
  /** Continue processing on errors (default: true) */
  continueOnError?: boolean;
  /** Progress callback */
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
  | { status: "error"; path: string; error: Error };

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

#### Performance Comparison

For 19 audio files:

- Sequential processing: ~90 seconds (4.7s per file)
- Batch with concurrency=4: ~8 seconds (11x faster)
- Batch with concurrency=8: ~5 seconds (18x faster)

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
  options?: BatchOptions,
): Promise<BatchResult<void>>;
```

An entry's `properties` values override its `tags` values for the same
normalized key — including a track/disc component supplied under a different
spelling — and both channels are applied in one save. A track/disc component
follows the same component contract as the Full API; see
[Track and disc numbers](#track-and-disc-numbers).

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

const updated = result.items.filter((i) => i.status === "ok").length;
console.log(`Updated ${updated} files`);
```

Mutator-callback variant `editTagsBatch()` — opens each file, applies
`mutator(audioFile, path)`, saves:

```typescript
function editTagsBatch(
  files: string[],
  mutator: (audioFile: AudioFile, path: string) => void,
  options?: BatchOptions,
): Promise<BatchResult<void>>;
```

#### Parameters

- `files`: Paths on disk to open, mutate, and save in place
- `mutator`: Called once per file with the open `AudioFile` and the `path` it
  was opened from; changes are saved automatically after it returns. The pair is
  a per-invocation contract, so a precomputed per-path plan needs no order
  coupling (a one-argument mutator keeps working)
- `options`: Same options as `writeTagsBatch()`

#### Returns

Promise with per-file `ok`/`error` items in input order plus `duration` — the
same result contract as `writeTagsBatch()`.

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

### createTagLib()

Create a `TagLib` instance from a pre-loaded Wasm module. This is a low-level
escape hatch for advanced loading scenarios (e.g. a custom-instantiated module
or a `deno compile` binary that embeds the Wasm). Most callers should use
[`TagLib.initialize()`](#taglib-initialize) instead, which loads the module for
you.

```typescript
function createTagLib(module: WasmModule): Promise<TagLib>;
```

#### Parameters

- `module`: An already-instantiated `WasmModule`

#### Returns

Promise resolving to a [`TagLib`](#taglib-class) instance wrapping the module.

### loadTagLibModule()

Load and instantiate the raw Wasm module without wrapping it in a `TagLib`. A
low-level loader for custom setups; most callers should use
[`TagLib.initialize()`](#taglib-initialize), which loads the module and wraps it
for you.

```typescript
function loadTagLibModule(options?: LoadTagLibOptions): Promise<TagLibModule>;
```

#### Parameters

- `options` (optional): [`LoadTagLibOptions`](#loadtagliboptions) — Wasm binary,
  URL, forced backend, etc.

#### Returns

Promise resolving to a `TagLibModule` (pass to [`createTagLib()`](#createtaglib)
to get a `TagLib`).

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
  - `wasmModule`: Precompiled Wasm module (Emscripten only; for Cloudflare
    Workers, where runtime compilation is blocked)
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

// Cloudflare Workers: a statically imported module, compiled at upload time
import taglibWasm from "taglib-wasm/taglib-web.wasm";
const workersTaglib = await TagLib.initialize({ wasmModule: taglibWasm });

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
WASI path open is seek-based and ignores it. A partially loaded handle cannot
`save()` or `getFileBuffer()` (both throw `FileOperationError`): use
`saveToFile()`, or open with `{ partial: false }` when you need the bytes.

##### Returns

Promise resolving to an `AudioFile` instance.

##### Throws

- `InvalidFormatError` if the file cannot be parsed as audio
- `FileOperationError` if a path cannot be read (for example a path outside
  the WASI preopens)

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
updateFile(path: string, tags: Partial<TagInput>): Promise<void>
```

##### Parameters

- `path`: File path to update
- `tags`: Object containing tags to update

##### Throws

- Error if file operations fail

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
): Promise<Uint8Array>
```

##### Parameters

- `input`: File path (string) for in-place editing, or audio data
  (Uint8Array/ArrayBuffer/File) for buffer-based editing
- `fn`: Callback that receives an `AudioFile` instance. Make your modifications
  inside this callback. The file is automatically saved and disposed after the
  callback returns.

##### Returns

- **File path input**: `Promise<void>` -- changes are saved to disk
- **Buffer input**: `Promise<Uint8Array>` -- returns the modified audio data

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
copyWithTags(sourcePath: string, destPath: string, tags: Partial<TagInput>): Promise<void>
```

##### Parameters

- `sourcePath`: Path to the source audio file
- `destPath`: Path where the copy will be saved
- `tags`: Tags to set on the copy (type `Partial<TagInput>`)

##### Example

```typescript
// Create a tagged copy
await taglib.copyWithTags("original.mp3", "copy.mp3", {
  title: "Copy of Original",
  artist: "Same Artist",
  comment: "This is a copy",
});

// Transcode workflow: copy tags to a re-encoded file
await taglib.copyWithTags("master.flac", "output.mp3", {
  comment: "Converted from FLAC",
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
  readonly mpegVersion?: number; // MPEG version (1 or 2, MP3 only)
  readonly mpegLayer?: number; // MPEG layer (1, 2, or 3, MP3 only)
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

Returns a `MutableTag` object with getters and setters for metadata fields. Each
read field is `undefined` when the tag does not carry it:

```typescript
interface MutableTag {
  // Read properties (readonly; undefined when absent)
  readonly title: string | undefined;
  readonly artist: string | undefined;
  readonly album: string | undefined;
  readonly comment: string | undefined;
  readonly genre: string | undefined;
  readonly year: number | undefined;
  readonly date: string | undefined; // Full release date (e.g. "1975-10-31"), the lossless companion to `year`. Same underlying tag at higher precision.
  readonly track: number | undefined;

  // Write methods (chainable)
  setTitle(value: string): MutableTag;
  setArtist(value: string): MutableTag;
  setAlbum(value: string): MutableTag;
  setComment(value: string): MutableTag;
  setGenre(value: string): MutableTag;
  setYear(value: number): MutableTag;
  setDate(value: string): MutableTag; // Set the full release date; `year` resyncs to the leading year. `setDate("")` clears both date and year.
  setTrack(value: number, total?: number): MutableTag; // Component write: value > 0 sets the number; a positive total sets the total; a non-positive value clears number and total; a non-positive total clears only the total.
}
```

##### Example

```typescript
const tag = file.tag();
console.log(tag.title); // Read
tag.setTitle("New Title").setArtist("New Artist"); // Write (chainable)
```

A multi-value field reads as its **first** value, the same scalar view on both
backends (e.g. a FLAC `TITLE` holding `["T1", "T2"]` reads as `"T1"`). Use
`properties()`, `getProperty()`, and `setProperties()` for the array view.
Writing the scalar read back is a no-op while the field holds more than one
value, so a read-modify-write loop never drops hidden values; to collapse it
deliberately, write a one-element list through `setProperties()`.

`tag().track` is the leading integer of the first number value, or `0` when
the number is absent, cleared, or not numeric — it never joins a total. The
Simple API's optional `track` field stays absent when no number can be derived.

Every setter returns the same `MutableTag`, so writes can be chained. `save()` is
not part of the chain: it is the terminal operation on the open `AudioFile`.

On MP4 these setters are field-level, not atom-level. A clear (`""` or `0`)
removes only the standard atom (`©nam`, `trkn`, `©day`, …) and leaves
an unowned freeform twin such as `----:com.apple.iTunes:TITLE` in place. The
comment setter is the exception: `setComment("")` writes the full PropertyMap,
so it applies the freeform twin-clear as well. `setTrack(n)` keeps a stated
pair's denominator; a `setProperties({ trackNumber })` write replaces the raw
pair. After an exact `setMP4Item("trkn"|"disk", …)`, `setTrack(n)` inherits
that exact denominator. There is no typed disc setter: write
`DISCNUMBER`/`DISCTOTAL` through the property map, or set `TagInput.discNumber`
in the Simple API.

#### Property Map Methods

##### properties()

Get all metadata properties as a key-value map. Includes both standard and
format-specific properties.

```typescript
properties(): PropertyMap
```

Returns:

```typescript
type PropertyMap =
  // Modeled keys (from PROPERTIES) are optional and autocompleted
  { [K in PropertyKey]?: string[] } & { [key: string]: string[] | undefined };
```

`properties()` reports the **owning tag's** map, following TagLib's tag union:
the first non-empty tag's property map (ID3v2 on MP3, the Vorbis comment on
FLAC, ID3v2 or the RIFF INFO block on WAV). It does not merge the union's other
tags. `tag()` is a separate, read-only per-tag projection: for each scalar
field it takes the first tag in union priority that holds a non-empty value,
and that entry's first value.

A value that exists only in a secondary tag — MPEG's APEv2, a FLAC's embedded
ID3v2/ID3v1, RIFF INFO when ID3v2 is the owning tag, ID3v1 under an ID3v2 —
therefore reads through `tag()` but is absent from `properties()`. It is not a
write-back hazard: writes are deltas of what the caller changed, so an
unrelated edit never rewrites or erases it.

The two write surfaces follow TagLib's own split. `setProperties()` and
`setProperty()` are `File::setProperties` writes and reach only the tags that
format's implementation writes: MPEG's ID3v2 and an existing ID3v1 (never
APEv2), FLAC's Vorbis comment (never the embedded ID3 tags), DSDIFF's ID3v2
(never DIIN), WAV's RIFF INFO and ID3v2, APE/MPC/WavPack's APEv2 and an
existing ID3v1, and TrueAudio's ID3v2 and an existing ID3v1. The `tag()` setters
are `TagUnion::set*` writes and broadcast to every tag in the union. To change
or clear a secondary-tag value on a format whose property-write subset excludes
it, use a `tag()` setter.

The Simple API (`applyTags`, `applyTagsToFile`, `writeTags`,
`writeTagsBatch`) is a property-map write: it folds the typed input into one
`setProperties` call, so its numeric fields follow the same format subset. On
MPEG, `applyTagsToFile(path, { track: 5 })` writes ID3v2 and an existing
ID3v1, never APEv2; call `tag().setTrack(5)` through the Full API when a
broadcast is intended. The ID3v1 track byte itself is unchanged: an existing
ID3v1 is a property owner for MPEG, so the simple API still updates it.

##### Track and disc numbers

`TRACKNUMBER`/`DISCNUMBER` and their `TRACKTOTAL`/`DISCTOTAL` totals (with the
`TRACKNUM`, `TRACK`, `TOTALTRACKS` and `TOTALDISCS` alias spellings) are
written as **components**. Nothing is derived from a read surface: a typed
number without a total may inherit a denominator the same tag already states,
and otherwise a component is written as supplied or left out when the tag
cannot represent it. A raw value is stored literally where the format can hold
it — duplicates, leading zeroes, `""`, and a complete `"n/total"` pair.

Writes are staged until `save()`. Before the save, `properties()` and
`getProperty()` show exactly what was supplied: a typed number appears under
its canonical key without a folded `"/total"`, an explicit total appears under
its own key, and a clear removes that key and every alias spelling of the
component. The staged view never applies the tag's own number/total precedence
and never synthesizes `"n/total"`; a read after the save shows the resolved
tag. On a folded tag, a staged total that a raw complete pair will supersede
is still displayed before the save; the saved value is the pair.
`getProperty()` additionally drops empty strings, so a literal-empty component
reads as absent there while `properties()` echoes it.

A typed setter (`tag().setTrack`) writes a numerator component. A raw
`setProperties({ trackNumber })` write is a raw numerator replacement — the
literal text, including a slash, is preserved. `setProperty(key, value)` is
the single-value raw write, and `removeProperty(key)` its clear.

The Simple API's numeric fields (`track`, `discNumber`, `totalTracks`,
`totalDiscs`) are property-map components, not typed setters: `applyTags`,
`applyTagsToFile`, `writeTags` and `writeTagsBatch` fold them into one
`setProperties` write and therefore reach only the format's property owners
(see above). A `tag().setTrack()` call is the broadcasting entry point.

**Clearing.** `[]`, `setProperty(key, "")` and `removeProperty(key)` remove a
component. A number clear also clears the sibling total unless the same update
supplies a total. A total clear removes the total: on a separate-field tag
that is the total property only; on a folded pair it strips a single agreed
denominator (or rejects at save when a primary tag's numerators disagree). On
the one-shot `TagInput` surface an empty string is a literal value, and
`{ track: 0 }`, `{ discNumber: 0 }`, `{ totalTracks: 0 }`,
`{ totalDiscs: 0 }` write `"0"`, not a clear. The clear paths are the typed
`setTrack(0)` (number and total) and an explicit empty list.

**Where the components are stored.**

- **Folded pair** — ID3v2 on MP3/AAC, TrueAudio, DSF and DSDIFF, and MP4's
  `trkn`/`disk`: number and total share one value. A total write replaces a
  stated denominator and preserves the numerator (`"5/11"` → `"5/12"`); a
  total with no number writes `0/<total>` on ID3v2 (MP4 stores `(0,total)`).
- **Separate fields** — Vorbis comments (FLAC/Ogg), APE, ASF, Matroska, and
  the WAV/AIFF `TXXX:TRACKTOTAL`/`DISCTOTAL` totals: number and total are
  independent. A total write or clear leaves the number alone, and a number
  write leaves a separate total alone (a number clear still clears its sibling
  total; see Clearing). A pair and a total supplied in the same update are
  both stored — a raw pair does not clear a stale separate total.
  - On WAV/AIFF, `tag().setTrack(n)` writes only `TRCK` and preserves its own
    slash (`"3/12"` → `"5/12"`); `setTrack(n, t)` writes `TRCK=n` plus
    `TXXX:TRACKTOTAL=t`; a total-only write or clear never rewrites `TRCK`.
  - On MP3, an APE tag that already exists keeps its own numerator: a total
    goes to its independent `TRACKTOTAL`/`DISCTOTAL` item, no number is
    invented, and an absent APE tag is not created.
  - On Xiph and APE, writing or clearing a component removes all of its alias
    spellings, not only the canonical key.
  - On ASF, the track number is `WM/TrackNumber` (a number write also removes
    the legacy `WM/Track` scalar) and the disc number is `WM/PartOfSet`.
    Totals are independent `TRACKTOTAL`/`DISCTOTAL` Unicode attributes — never
    folded into the number attributes. A total replaces the same-name
    attributes that have no stream or language selector and a Unicode (or,
    for a number, DWord) type, including case variants and the
    `TOTALTRACKS`/`TOTALDISCS` aliases, in caller order; a replaced number may
    have been stored as a DWord and becomes a canonical Unicode attribute. A
    qualified or differently typed same-name attribute is preserved. Number
    reads keep TagLib's selector-insensitive, deduplicating projection; totals
    collect the eligible Unicode attributes individually, canonical name
    first, retaining duplicate values. A preserved qualified attribute can
    therefore remain visible in `properties()` after a targeted clear.
    Caller order is guaranteed for the targeted unqualified Unicode values.
    The format renders the first extended-content-eligible value into the
    Extended Content Description Object and the rest into the Metadata Library
    Object; when the final value cannot occupy that slot (>64 KiB, a GUID or a
    qualified value) and no preserved value can either, exact order is
    physically impossible and the renderer moves the last eligible value to
    the end — the minimal displacement the format allows (for example
    `[A, B, large]` reads back `[A, large, B]` on a header-extension-first
    file).
  - On Matroska, only StringType records whose four UIDs are zero are matched:
    translated `PART_NUMBER`/`TOTAL_PARTS` at `Track` or `None` (track family)
    or `Album` (disc family), plus literal property-name records at
    `Track`/`None`. Matched records keep their language and default flag;
    surplus values are created at the canonical target with its defaults, so a
    matched `None` record is rewritten there. Caller order is preserved.
  - On FLAC with no Vorbis-comment block, the written track/total values (and
    an intended absence) survive the save on both backends.
- **ID3v1 track byte** — written only when the resolved number is a single
  ASCII integer in `0..255` (a literal `0` included). A total-only write, a
  multi-value or non-numeric number, or an excluded component leaves the
  existing byte untouched and preserves a 30-byte ID3v1.0 comment region
  (no v1.0→v1.1 layout change).
- **MP4 pair atoms** — `trkn` and `disk` hold one integer per component in
  `0..32767` (optional leading zeroes). A raw value may be a bare integer or
  exactly one `n/t` pair with both components in range; `"03/012"` is accepted
  and reads back `"3/12"`. A malformed or out-of-range value throws
  `MetadataError` with `details.code === "INVALID_INPUT"`; more than one value
  throws `AMBIGUOUS_VALUE`. Both happen at the call, before anything is
  staged.

**Later write wins** (folded and MP4 pairs):

- A raw complete pair wins over a total supplied earlier or in the same
  update: its denominator is kept.
- A total supplied strictly later replaces that denominator and preserves the
  numerator text (`"3/12"` then `"15"` saves `"3/15"`); a later total clear
  strips it (`"3"`).
- A later bare raw number combines with a still-staged total. Without one it
  writes the number bare, replaces the pair, and removes obsolete totals — a
  raw numerator never inherits a stated denominator. A later typed numerator
  replaces the raw numerator; a staged total continues to apply, and with no
  total it inherits a single agreed denominator (or is rejected at save when
  they disagree).
- On a separate-field tag the components are independent: a later typed
  number writes only the number, and an explicit total governs the total read
  while it exists — even when the total is not numeric. Clearing the total
  reveals the raw `"3/12"` suffix again.
- On a secondary folded tag (for example the ID3v2 tag a FLAC file may also
  carry), a multi-value supplied numerator list is stored verbatim even after
  a later total-value write; only a strictly later total **clear** strips its
  supplied denominators. Disagreement there never fails the save: a total
  clear removes the separately addressable totals and leaves disagreeing
  joined values unchanged, and a multi-value total leaves the supplied
  numerator bare.

**Spellings and precedence.** Pair spellings are normalized
case-insensitively. Within one update the canonical spelling (`TRACKNUMBER`,
`TRACKTOTAL`, `DISCNUMBER`, `DISCTOTAL`) outranks an alias (`TRACKNUM`,
`TRACK`, `TOTALTRACKS`, `TOTALDISCS`) regardless of key order; among
equal-rank spellings the last supplied entry wins. A batched `properties` entry
overrides `tags` for the same component before that rank is applied. One
update is one operation: a numerator assignment and its implicit sibling total
clear are applied before an explicit total supplied by the same update.

**Partial writes and ambiguity.** A typed number without a total, or a total
without a number, consults the tag's existing state:

- For a number write the candidates are each existing number value's stated
  slash suffix (the text after the first `/`) and each eligible separate total
  value, compared as exact text including leading zeroes; on WAV/AIFF only the
  number frame's own suffix participates. For a total write they are each
  existing numerator.
- Zero candidates → the component is written bare (a total-only write on
  ID3v2 writes `0/<total>`); one distinct candidate → it is inherited or
  folded; more than one → `save()` throws `MetadataError` with
  `details.code === "AMBIGUOUS_VALUE"`, the file is unchanged, and the write
  stays staged for a corrected retry.
- Agreement is evaluated across the strings of one value (`"3/4,3/5"` agrees
  on the numerator for a total write but disagrees on the denominator for a
  number-only write) and across multiple values.
- A conflicting numerator needs an explicit numerator replacement or clear; a
  conflicting denominator needs an explicit total replacement or clear, or a
  raw numerator replacement. Repeating the same partial write does not resolve
  it, and a total-only replacement never resolves conflicting numerators.

**Rejection phases.** Only checks that can be decided from the operation's
components — including components staged by earlier writes — reject at the
call, with nothing staged: the MP4 pair grammar and multiplicity above, and —
on a folded ID3v2 primary — a multi-value total or a total combined with a
multi-value number. Both use `MetadataError` with `details.code` set.
Ambiguity that depends on the tags already on the file is a `save()` rejection
(`AMBIGUOUS_VALUE`). A rejected save leaves the file bytes (or the in-memory
buffer) unchanged; a general I/O failure may leave a partial destination (see
`saveToFile()`).

**Empty values and NULs.** An empty string in a component list is a literal
value, not a clear. ASF and Matroska store it (including list elements); APE
stores leading and interior empty elements when the final element is
nonempty, and excludes a trailing empty element; ID3v2 and Xiph exclude any
component containing an empty element; WAV INFO skips a multi-value number and
excludes a single empty one; MP4 rejects it (`INVALID_INPUT`). An embedded NUL
excludes the component on every text tag and is rejected by MP4. An exclusion
is not an error: the existing representation is left untouched and the other
components in the same write still apply. On a folded text tag an excluded
number or total excludes the whole joined value rather than writing part of
it.

**Settlement.** A successful save that commits to the source (a buffer save,
or a path save to the source) settles every staged write — a second save with
no edits writes nothing. A failed save retains them. A save to a different
file does not settle the editing handle: it keeps its staged writes and its
latest committed source, so a later save to the source still writes them.
Pair-only edits produce byte-identical files on both Wasm backends; an edit
history that also changes unrelated fields is not promised full-byte equality
(their non-pair order is a separate contract).

##### setProperties()

Merge a partial PropertyMap into the file: keys in the map are replaced, keys it
omits are left unchanged, and an empty array removes a key. Both backends behave
the same way; `setProperties({ albumArtist: ["VA"] })` changes only
`albumArtist`.

`TRACKNUMBER`/`DISCNUMBER` and their totals are component writes; see
[Track and disc numbers](#track-and-disc-numbers) for the storage rules,
later-write precedence, literal values and both rejection phases.

A total-only write on a folded pair replaces the denominator the number
already states (`"5/11"` → `"5/12"`) and preserves the numerator; on a
separate-field tag it writes the total property and leaves the number alone.
A pair and a total in the same map are one component write. A check that can
be decided from the staged components without consulting the tags rejects the
call with `MetadataError` and `details.code` set (MP4 grammar and multiplicity;
a folded ID3v2 multi-value total, or a total combined with a multi-value
number). An ambiguity that depends on the tags already on the file is rejected
by `save()` with `details.code === "AMBIGUOUS_VALUE"`, leaving the file
unchanged and the write staged. A pending raw replacement or removal of a
pair's ID3v2 frame is final for that frame ID and is excluded from the typed
resolution, so it can resolve a save-time ambiguity.

On DSDIFF, the legacy DIIN chunk carries exactly one Latin-1 title and artist.
A title/artist value DIIN cannot represent — a non-Latin-1 character or a
multi-value list — is written to the ID3v2 chunk only; a clear reaches DIIN
normally. This avoids a declared DIIN length that the Latin-1 payload cannot
fill. Successive writes follow **the last representable write wins**: every
representable title/artist write (or clear) updates the DIIN copy, and an
unrepresentable one leaves it in place. If the FINAL written value is
unrepresentable, that last representable value is still what a save writes to
DIIN, so the saved bytes agree on both backends. A clear followed by an
unrepresentable value removes the DIIN copy on both.

```typescript
setProperties(properties: PropertyMap): void
```

##### getProperty()

Get all values for a property key. Tag reads are arrays (taglib-sip2) —
`undefined` means the key is absent; use `?.[0]` for the first value. The scalar
convenience lives in the typed accessors (`tag().title`). A literal empty
value is dropped here (`[""]` reads as `undefined`), while `properties()`
echoes it.

```typescript
getProperty(key: string): string[] | undefined
```

##### setProperty()

Set a single property value.

A `TRACKNUMBER`/`DISCNUMBER` value is a numerator and a `TRACKTOTAL`/
`DISCTOTAL` value is a total. The component rules, literal values, and both
rejection phases are the same as `setProperties()`; see
[Track and disc numbers](#track-and-disc-numbers).

```typescript
setProperty(key: string, value: string): void
```

##### removeProperty()

Remove a single property by key. Equivalent to `setProperty(key, "")` — the
empty-string clearing contract, made explicit (taglib-qyw2): an empty write
removes the property from the file on save on both backends. Empty-string
values are never stored as a clear. For `TRACKNUMBER`/`DISCNUMBER` this also
clears the sibling total unless the same update supplies one; for
`TRACKTOTAL`/`DISCTOTAL` it clears the total component only.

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
getPictures(): Picture[]
```

Returns an array of `Picture` objects:

```typescript
interface Picture {
  readonly mimeType: string;
  readonly data: Uint8Array;
  readonly type: PictureType;
  readonly description?: string;
}
```

##### setPictures()

Set pictures/cover art in the audio file (replaces all existing).

```typescript
setPictures(pictures: Picture[]): void
```

An empty list clears pictures on every format. A non-empty list throws
`UnsupportedFormatError` on formats with no picture-capable tag (MOD, S3M, XM,
IT, SHN) before either backend sees the write.

##### addPicture()

Add a single picture to the audio file.

```typescript
addPicture(picture: Picture): void
```

Throws `UnsupportedFormatError` on the same formats. APEv2 (APE, WavPack, MPC)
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
`UnsupportedFormatError`. `setChapters([])` clears all chapters. For MP3, an
omitted `endTimeMs` is filled from the next chapter's start (and from the track
duration for the last chapter). Call `save()` to persist.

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
throws `UnsupportedFormatError`. Raw payloads remain reachable through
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

Encode and write a `bext` chunk. Throws `UnsupportedFormatError` for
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
getBextData(): Uint8Array | undefined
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

#### Raw ID3v2 Frame Methods (MP3 / ADTS AAC)

Escape hatch for reading/writing raw ID3v2 frame bodies by frame ID — for vendor
or unmodeled frames (`RGAD`, `NCON`, `SYTC`, custom `TXXX`, …) that have no
dedicated `AudioFile` method.

##### getId3v2Frames()

Get every frame with the given ID (or, with no argument, every frame in the
tag).

```typescript
getId3v2Frames(id?: string): Id3v2Frame[]
```

##### setId3v2Frames()

Replace ALL frames carrying `id` with the given bodies. An empty array removes
them all.

```typescript
setId3v2Frames(id: string, data: Uint8Array[]): void
```

##### removeId3v2Frames()

Remove every frame with this ID. Equivalent to `setId3v2Frames(id, [])`.

```typescript
removeId3v2Frames(id: string): void
```

`data` is the frame body without the 10-byte header — the caller owns the body
encoding. Bytes round-trip verbatim for frames TagLib does not model. For
TagLib-modeled IDs (`TIT2`, `APIC`, …): typed getters see a raw write only after
`save()`, which re-reads the handle from the bytes it wrote; bytes may be
normalized by that save or a later one; and raw reads reflect persisted state
plus pending raw writes — not pending typed edits (backend-dependent). A typed
write to the same ID as a pending raw write is ignored until the file is saved:
the typed change is applied first and the raw frame is replayed on top, so a
pending raw REMOVAL stays authoritative even if a later typed write names the
same ID — only a successful save settles it. A pending raw `TRCK`/`TPOS` is
likewise final for that frame ID and is excluded from typed track/disc
resolution. A pending raw `TXXX` operation owns the whole `TXXX` frame ID:
removal removes every `TXXX` frame and replacement keeps exactly the supplied
bodies, so an unrelated description survives a typed track/disc write only
when no raw `TXXX` write is pending. Frames with
compression/encryption flags are not supported for write (writes emit zero
flags). `Id3v2Frame.flags` exists for forward compatibility, but reads never
populate it today — TagLib always blanks header flags when re-rendering a frame.
On both backends, a raw write to an ID3v1-mapped frame ID (`TIT2`, `TPE1`,
`TALB`, `COMM`, `TCON`, `TDRC`, `TRCK`) suspends the usual ID3v1↔ID3v2
duplicate-sync for the save that replays it; a successful save settles the raw
write.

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
`cpil` `"true"` reads `"0"`), and a removal reads `undefined`. For `trkn` and
`disk` the rendered value is the resolved pair, including pending number/total
component writes and removals, independent of the staged property overlay; a
zero total renders bare (`"7/0"` reads `"7"`).

##### Parameters

- `key`: a 4-character MP4 atom name (four Latin-1 bytes, for example `©grp`)
  or a `----:mean:name` freeform key (for example
  `----:com.apple.iTunes:iTunNORM`). Other keys read as `undefined`.

##### Throws

- Error if not an MP4 file
- `MetadataError` for `covr`, `stem` or `chpl` (use `getPictures()` or
  `getChapters()`)

##### setMP4Item()

Set an MP4-specific metadata item.

```typescript
setMP4Item(key: string, value: string): void
```

##### Parameters

- `key`: a 4-character MP4 atom name (four Latin-1 bytes) or a
  `----:mean:name` freeform key. An atom with no property mapping (for example
  `abcd`) is written as that atom on both backends; a bare key that is neither
  form is rejected. `covr`, `stem` and `chpl` are rejected; `rtng`
  is the advisory byte, an integer 0–255 (an empty value removes it).
- `value`: Item value (at most 1 MiB); an empty string removes the atom. Each
  call changes exactly the atom it names. Calls apply in order: a property
  write drops the pending text atoms it supersedes, and the item/list log is
  applied to the file last, so an item write after a property write wins for
  that atom in the same save. A typed (non-UTF-8) freeform atom is never
  removed by a property clear; it is replaced by a non-empty item/list write
  under its own key, or by a property write TagLib stores on that exact atom
  (a `title` write lands on `©nam`, so a typed `----:…:TITLE` twin survives).

For `trkn` and `disk`, `value` is the pair `"n"` or `"n/t"`: each component is
an ASCII decimal integer in `0..32767` with optional leading zeroes, so
`"03/012"` is accepted and reads back `"3/12"`. An empty string removes the
atom; a malformed or out-of-range value throws `MetadataError` with
`details.code === "INVALID_INPUT"`.

An exact pair replacement supersedes earlier number/total component writes and
is retained as an independent baseline: a later `tag().setTrack(n)` inherits
that exact denominator, a later raw `TRACKNUMBER` replacement replaces the
pair, and a later total write or clear adjusts the denominator (`"5/10"` then a
total clear saves `(5,0)`, which reads back `"5"`). An exact removal leaves no
number, so a later total writes `0/<total>`. A total clear with no atom
creates nothing. The property overlay starts from the ordinary projection of
the original atoms with pending exact edits applied, so an exact `"5/10"`
alone makes `tag().track === 5` with no component write staged.

##### Throws

- Error if not an MP4 file, or if the key is neither a 4-character atom name
  nor a `----:mean:name` freeform key
- `MetadataError` for `covr`, `stem` or `chpl`, or for an `rtng` value that is
  not an integer 0–255
- `MetadataError` with `details.code === "INVALID_INPUT"` for a malformed or
  out-of-range `trkn`/`disk` value

##### removeMP4Item()

Remove an MP4-specific metadata item.

```typescript
removeMP4Item(key: string): void
```

Removes exactly the atom named. An unowned freeform twin of the same field, a
typed atom, and every other atom are left alone. `covr`, `stem` and `chpl` are
rejected; `rtng` clears the advisory byte. Removing `trkn`/`disk` also clears
any pending number/total component writes for that family.

##### Parameters

- `key`: a 4-character MP4 atom name (four Latin-1 bytes) or a
  `----:mean:name` freeform key to remove

##### Throws

- Error if not an MP4 file, or if the key is neither form
- `MetadataError` for `covr`, `stem` or `chpl`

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

The exact-atom guarantee covers the atoms these calls name. A save is a
delta: it applies only the fields and atoms the caller wrote, so an unrelated
freeform atom or pair total is never re-encoded. A property write applies to
its own field only, but "field" includes that field's other spellings: a clear
deletes an unowned UTF-8 freeform twin, and a write replaces an alias spelling
it finds (a typed, non-UTF-8 twin survives). `tag()`/`properties()` twin-only
reads — a freeform twin answering for a standard atom it does not own — remain
a separate, pre-existing divergence (`taglib-6ubi.22`).

##### getMP4FreeformItems()

Read every MP4 freeform (`----:mean:name`) item with its AtomDataType and raw
value. This is the lossless path for binary freeform atoms (for example an
Acoustid fingerprint) that `properties()` would coerce to text.

```typescript
getMP4FreeformItems(): MP4FreeformItem[]

interface MP4FreeformItem {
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
  value: string | number | Uint8Array;
}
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

- Error if not an MP4 file

##### setMP4FreeformItems()

Replace all freeform items. Entries with the same `mean`, `name`, and `type`
are grouped into one atom; an empty array clears every freeform item. Standard
MP4 atoms are unaffected. A single atom cannot mix types; a mixed list throws
`MetadataError`.

The write is an ordered diff: only atoms whose values changed are written, and
each write names its exact `mean`/`name` atom. Typed atoms take part in the
list; a property clear never removes one, and a non-empty item/list write under
its own key (or a property write TagLib stores on that exact atom) replaces it.

Because the PropertyMap cannot represent binary or typed values, a text-only
clear such as `clearTags()` removes the UTF-8 freeform items but leaves
binary/typed atoms in place. Use `setMP4FreeformItems([])` to clear every
freeform item.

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

- Error if not an MP4 file
- `MetadataError` for an empty/colon-containing mean or name, an out-of-range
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

Both are freeform MP4 atoms, written with Apple's exact casing (`iTunNORM` /
`iTunSMPB`) rather than an upper-cased variant, so other tools recognise them.

```typescript
// Volume normalization (iTunNORM)
file.setProperty("appleSoundCheck", iTunNORM);
file.getProperty("appleSoundCheck"); // string[] | undefined

// Gapless playback: encoder delay and padding (iTunSMPB)
file.setProperty("appleGaplessInfo", iTunSMPB);
file.getProperty("appleGaplessInfo"); // string[] | undefined
```

#### File Operations

##### save()

Save changes to the in-memory buffer, or in place for a WASI path open.

```typescript
save(options?: SaveOptions): boolean
```

Returns `true` if successful. A failed write throws `FileOperationError` — in
particular when the handle is partially loaded (open with `{ partial: false }`
or use `saveToFile()`), and when a WASI path-mode write fails.

A track/disc write that becomes ambiguous only against the tags already on the
file (for example several numbers that state different denominators) is
rejected here, before anything is written, with `MetadataError` and
`details.code === "AMBIGUOUS_VALUE"` — never `InvalidFormatError` and never a
silent `false`. The file bytes (or the in-memory buffer) are unchanged and the
accepted write stays staged, so a corrected write can save on the same handle.
Checks that can be decided from the staged components without consulting the
tags (MP4 pair grammar and multiplicity, a folded ID3v2 multi-value total)
reject at the write instead; see
[Track and disc numbers](#track-and-disc-numbers).

A successful save to the source settles every staged write: a second `save()`
with no edits writes nothing. A failed save keeps them for a corrected retry.
Saving to a different file with `saveToFile()` does not settle the handle you
are editing.

`SaveOptions` is MP3/ID3-only and is ignored for other formats:

- `id3v2Version?: 3 | 4` — version written for MP3 files (default `4`). v2.3
  output is TagLib's documented lossy downgrade: TDRC becomes TYER+TDAT+TIME,
  TDOR becomes TORY, TIPL/TMCL become IPLS, v2.4-only frames are dropped, and
  UTF-8 text is coerced to UTF-16.
- `id3v1?: "write" | "keep" | "remove"` — `"write"` (default) syncs ID3v1 from
  ID3v2; `"keep"` leaves the on-disk ID3v1 block untouched (ID3v2 and any APEv2
  change the write made are still saved); `"remove"` deletes the ID3v1 block.
  The values are exported as the `Id3v1SaveMode` type.

**Note**: For a buffer or `File` input this modifies the in-memory
representation only; write the buffer to disk or use `saveToFile()`. A handle
opened from a path on the WASI backend writes that file directly.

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

**Smart Save for Partial Loading**: When the file was opened with partial
loading enabled, `saveToFile()` automatically loads the complete file before
saving, ensuring all audio data is preserved while applying your metadata
changes.

The destination decides settlement. An omitted `path` for a handle opened from
a path, the source path, an equivalent relative/absolute spelling, or a
symlink to the source is an in-place save: it settles the staged writes only
after the destination write commits, and a partial handle rebuilds next time
from the committed source. A different-file destination is a copy: the
editing handle keeps its staged writes and its latest committed source, so a
later save to the source still writes them. A successful in-memory `save()`
also advances that committed source, so a later save-as does not reload an
older path.

A rejection before the write leaves the destination and the source untouched
and keeps the editing handle's staged writes. A general I/O failure can leave
a partial destination (the write is not transactional); the staged writes and
the last committed source remain for a corrected retry. If the destination
write commits but the handle then fails to reload, the error is reported and
the committed edits are not replayed by a later save.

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
getFileBuffer(): Uint8Array
```

Returns the complete audio file with any modifications.

###### Throws

- `FileOperationError`: If the file is partially loaded — a `File` larger than
  the header and footer windows on either backend, or a path opened on the
  Emscripten backend. Only those windows are in memory, so there is no complete
  file to return. Use `saveToFile()`, or open with `{ partial: false }`. A WASI
  path open is never partial and reads the file's bytes from disk.
- `FileOperationError`: If the file was opened from a path on the WASI backend
  (path mode) and the data cannot be read back from disk — for example, the
  source file was moved or deleted after opening. The buffer is never silently
  empty on failure. Note that when combined with `save()`, the save has already
  written to disk before this read-back — a caught error does not mean the file
  is untouched.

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

#### TagLibModule

The Emscripten module interface (advanced usage):

```typescript
interface TagLibModule {
  HEAPU8: Uint8Array;
  allocate(buffer: ArrayBufferView, allocator: number): number;
  _malloc(size: number): number;
  _free(ptr: number): void;
  UTF8ToString(ptr: number): string;
  stringToUTF8(str: string, outPtr: number, maxBytesToWrite: number): void;
  lengthBytesUTF8(str: string): number;
  // ... additional internal methods
}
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

A buffer paired with a name, so batch results can be correlated back to their
source.

```typescript
interface NamedAudioInput {
  readonly name: string;
  readonly data: Uint8Array | ArrayBuffer;
}
```

#### TagInput

Input shape for writing tags; every field accepts a single string or a
`string[]`.

```typescript
interface TagInput {
  // Basic fields
  readonly title?: string | string[];
  readonly artist?: string | string[];
  readonly album?: string | string[];
  readonly comment?: string | string[];
  readonly genre?: string | string[];
  readonly year?: number;
  readonly date?: string | string[]; // wins over `year` when both set
  readonly track?: number; // literal 0 is a value; an explicit empty list clears
  // Raw track field ("03", "3/12"); wins over `track` when both set, because it
  // preserves padding and the "/total" suffix a number cannot represent. ""
  // is a literal value; [] clears the number (and its sibling total)
  readonly trackNumber?: string | string[];

  // Extended string fields (abbreviated)
  readonly albumArtist?: string | string[];
  readonly composer?: string | string[];
  readonly copyright?: string | string[];
  readonly isrc?: string | string[];
  readonly musicbrainzTrackId?: string | string[];
  readonly replayGainTrackGain?: string | string[];
  readonly appleSoundCheck?: string | string[]; // iTunNORM
  readonly appleGaplessInfo?: string | string[]; // iTunSMPB
  // ...plus sort fields and further MusicBrainz/AcoustID/ReplayGain IDs

  // Extended numeric / boolean fields
  readonly discNumber?: number; // literal 0 is a value, not a clear
  readonly totalTracks?: number; // literal 0 is a value; [] clears
  readonly totalDiscs?: number;
  readonly bpm?: number;
  readonly compilation?: boolean;
}
```

Writing the number/total components follows the raw `TRACKNUMBER`/
`DISCNUMBER` and `TRACKTOTAL`/`DISCTOTAL` rules; see
[Track and disc numbers](#track-and-disc-numbers). On a folded tag (ID3v2 on
MP3/AAC/TrueAudio/DSF/DSDIFF, and MP4) a total replaces a stated denominator
and preserves the numerator: `applyTags({ totalTracks: 11 })` on a file
reading `"3/12"` writes `"3/11"`. On a separate-field tag (Vorbis on FLAC/Ogg,
APE, ASF, Matroska, and the WAV/AIFF TXXX total) it is an independent property
and the number is left alone. A pair and a total supplied together are one
component write: a complete raw pair keeps its own denominator, while a bare
number combines with the total. `track`, `discNumber`, `totalTracks` and
`totalDiscs` of `0` are literal values; `""` is a literal string; an explicit
empty list clears. `trackNumber` wins over the numeric `track` when both are
supplied.

An ambiguity that depends on the tags already on the file — several existing
numbers disagreeing on a denominator, for example — surfaces when the
operation saves, as `MetadataError` with
`details.code === "AMBIGUOUS_VALUE"`; the input is never silently
reinterpreted.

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
interface Id3v2Frame {
  id: string; // 4-character frame ID, e.g. "TXXX", "RGAD"
  data: Uint8Array; // frame body, without the 10-byte frame header
  flags?: number; // reserved for forward compatibility; never populated today
}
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
  getProperty<K extends FormatPropertyKey<F>>(
    key: K,
  ): PropertyValue<K>[] | undefined;
  setProperty<K extends FormatPropertyKey<F>>(
    key: K,
    value: PropertyValue<K>,
  ): void;
}
```

#### LoadTagLibOptions

Options passed to `TagLib.initialize()` / `loadTagLibModule()` to control how
the Wasm module loads.

```typescript
interface LoadTagLibOptions {
  wasmBinary?: ArrayBuffer | Uint8Array; // pre-loaded Wasm binary
  wasmModule?: WebAssembly.Module; // precompiled module (Workers)
  wasmUrl?: string; // custom Wasm URL/path
  forceWasmType?: "wasi" | "emscripten"; // force a backend
  disableOptimizations?: boolean; // default false
}
```

`wasmBinary` and `wasmModule` are Emscripten-only: supplying either selects the
Emscripten backend in auto mode, and combining it with `forceWasmType: "wasi"`
throws — the WASI backend loads from a filesystem path or URL, so use `wasmUrl`
with it. `wasmModule` takes precedence over `wasmBinary` and `wasmUrl`; it is
the path for Cloudflare Workers, where workerd rejects runtime Wasm compilation
and code generation from strings. When a `forceWasmType` choice fails to load,
initialization throws rather than silently serving the other backend.

#### TagLibErrorCode

The `code` carried by every `TagLibError`, for programmatic error handling.

```typescript
type TagLibErrorCode =
  | "INITIALIZATION"
  | "INVALID_FORMAT"
  | "UNSUPPORTED_FORMAT"
  | "FILE_OPERATION"
  | "METADATA"
  | "MEMORY"
  | "ENVIRONMENT"
  | "WASM_MEMORY"
  | "MODULE_LOAD"
  | "WASI_HOST";
```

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

The Full API works in Cloudflare Workers. Workers cannot compile Wasm at
runtime, so import the packaged module and pass it to `TagLib.initialize`;
Wrangler compiles it at upload time.

```typescript
import taglibWasm from "taglib-wasm/taglib-web.wasm";
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize({ wasmModule: taglibWasm });

// Use the same API as in other environments
using file = await taglib.open(audioBuffer);
const tag = file.tag();
console.log(tag.title);
```

See the [Cloudflare Workers guide](/advanced/cloudflare-workers) for the
Wrangler configuration.

## Error Handling

### Error Types

TagLib-Wasm provides specific error types for better error handling:

#### TagLibInitializationError

Thrown when the Wasm module fails to initialize.

```typescript
import { TagLibInitializationError } from "taglib-wasm";

try {
  const taglib = await TagLib.initialize();
} catch (error) {
  if (error instanceof TagLibInitializationError) {
    console.error("Failed to initialize TagLib:", error.message);
  }
}
```

#### UnsupportedFormatError

Thrown by feature APIs that do not support the current format (for example
`setBext()` on an MP3). Opening a file that cannot be parsed throws
`InvalidFormatError` instead.

```typescript
import { UnsupportedFormatError } from "taglib-wasm";

try {
  file.setBextData(new Uint8Array());
} catch (error) {
  if (error instanceof UnsupportedFormatError) {
    console.error("Format not supported:", error.format);
  }
}
```

#### InvalidFormatError

Thrown when the file is corrupted or has an invalid format.

```typescript
import { InvalidFormatError } from "taglib-wasm";

try {
  using file = await taglib.open(corruptedBuffer);
} catch (error) {
  if (error instanceof InvalidFormatError) {
    console.error("File is corrupted or invalid:", error.message);
    console.error("Buffer size:", error.bufferSize);
  }
}
```

#### MetadataError

Thrown when metadata operations fail.

```typescript
import { MetadataError } from "taglib-wasm";

try {
  const tag = file.tag();
} catch (error) {
  if (error instanceof MetadataError) {
    console.error("Failed to read metadata:", error.message);
  }
}
```

#### FileOperationError

Thrown when file system operations fail.

```typescript
import { FileOperationError } from "taglib-wasm";

try {
  await file.saveToFile("/readonly/path.mp3");
} catch (error) {
  if (error instanceof FileOperationError) {
    console.error("File operation failed:", error.message);
  }
}
```

### Error Checking Utilities

```typescript
import {
  isEnvironmentError,
  isFileOperationError,
  isInvalidFormatError,
  isMemoryError,
  isMetadataError,
  isTagLibError,
  isUnsupportedFormatError,
} from "taglib-wasm";

try {
  // ... taglib operations
} catch (error) {
  if (isTagLibError(error)) {
    console.error(`TagLib error [${error.code}]: ${error.message}`);
    console.error("Details:", error.details);
  }
}
```

### Best Practices

1. **Always check file validity**:

   ```typescript
   using file = await taglib.open(buffer);
   if (!file.isValid()) {
     throw new Error("Invalid file");
   }
   ```

2. **Handle save failures**:

   ```typescript
   if (!file.save()) {
     console.error("Failed to save changes");
   }
   ```

3. **Use `using` for automatic cleanup**:

   ```typescript
   using file = await taglib.open("song.mp3");
   // ... operations
   // file is automatically disposed when it goes out of scope
   ```

4. **Wrap with try-catch for error reporting**:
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

- Base overhead: ~2-4MB for Wasm module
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
