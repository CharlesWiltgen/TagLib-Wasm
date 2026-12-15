# TagLib-Wasm

[![Tests](https://github.com/CharlesWiltgen/TagLib-Wasm/actions/workflows/ci.yml/badge.svg)](https://github.com/CharlesWiltgen/TagLib-Wasm/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/taglib-wasm.svg)](https://www.npmjs.com/package/taglib-wasm)
[![npm downloads](https://img.shields.io/npm/dm/taglib-wasm.svg)](https://www.npmjs.com/package/taglib-wasm)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/CharlesWiltgen/TagLib-Wasm/blob/main/LICENSE)
<br>[![Built with](https://img.shields.io/badge/TypeScript-6-3178c6.svg?logo=typescript&logoColor=f5f5f5)](https://www.typescriptlang.org/)
[![Built with Emscripten](https://img.shields.io/badge/Built%20with-Emscripten-4B9BFF.svg)](https://emscripten.org/)
[![Built with WebAssembly](https://img.shields.io/badge/Built%20with-WebAssembly-654ff0.svg?logo=webassembly&logoColor=white)](https://webassembly.org/)
[![Built with TagLib](https://img.shields.io/badge/Built%20with-TagLib-brightgreen.svg)](https://taglib.org/)
<br>[![Node.js](https://img.shields.io/badge/Node.js-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Bun](https://img.shields.io/badge/Bun-000000?logo=bun&logoColor=white)](https://bun.sh/)
[![Deno](https://img.shields.io/badge/Deno-000000?logo=deno&logoColor=white)](https://deno.land/)
[![Browsers](https://img.shields.io/badge/Browsers-E34C26?logo=html5&logoColor=white)](https://html.spec.whatwg.org/multipage/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Electron (Node.js)](https://img.shields.io/badge/Electron%20%28Node.js%29-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)

TagLib-Wasm is the **universal tagging library for TypeScript/JavaScript**
(TS|JS) platforms: **Node.js**, **Bun**, **Deno**, **browsers**,
**Cloudflare Workers**, and **Electron** (via Node.js).

## Features

- **Local filesystem support** – On Node.js and Deno, WASI enables seek-based
  I/O that reads only headers and tags from disk — not entire files
- **Automatic runtime optimization** – Auto-selects WASI (server) or Emscripten
  (browser) for optimal performance with no configuration
- **Broad format support** – MP3, ADTS/raw AAC, MP4/M4A, FLAC, Ogg
  Vorbis/Opus/Speex, WAV/AIFF, WMA/ASF, APE, MPC, WavPack, True Audio, and
  Matroska/WebM, auto-detected from content
- **TypeScript first** – Complete type definitions and modern API
- **Wide TS/JS runtime support** – Node.js, Bun, Deno, browsers,
  Cloudflare Workers, and Electron (Node.js)
- **Format abstraction** – Handles container format details automatically when
  possible
- **Rich metadata** – Cover art, ratings, chapters (MP3 `CHAP`, MP4
  QuickTime/Nero), and broadcast metadata (BWF `bext`/iXML for WAV/FLAC)
- **Value fidelity** – Tag values round-trip verbatim: a `"3/12"` track or a
  zero-padded `"03"` survives in text-based formats, MP4's binary `trkn`
  normalizes it to `"3"` as TagLib requires, and MP4 freeform atoms keep their
  exact casing and vendor `mean`, so other tools still recognise them
- **Self-contained Wasm** – TagLib ships compiled in the package; no native
  modules, system libraries, or post-install download
- **Cross-backend parity** – The same scenario runs on the WASI and Emscripten
  backends; `tests/PARITY-COVERAGE.md` inventories the coverage
- **Two API styles** – Use the "Simple" API for one-shot reads and writes, batch
  helpers, cover art, and checksums, or the full "Core" API for more advanced
  applications
- **Batch folder operations** – Scan directories, process multiple files, find
  duplicates, and export metadata catalogs

## Installation

### Node.js

```bash
npm install taglib-wasm
```

> **Note:** Requires Node.js v24.23.0 or higher (the Node 24 LTS line) for WASI and
> WebAssembly exception handling support. To consume the package as TypeScript source
> (e.g., via `tsx`), see the
> [installation guide](https://charleswiltgen.github.io/TagLib-Wasm/guide/installation.html).

### Bun

```bash
bun add taglib-wasm
```

### Deno

Deno installs from JSR or from npm:

```typescript
import { TagLib } from "jsr:@charlesw/taglib-wasm"; // JSR
// or
import { TagLib } from "npm:taglib-wasm"; // npm
```

### Electron (Node.js)

```bash
npm install taglib-wasm
```

taglib-wasm works in Electron's main process (which is Node.js). For the
renderer process, expose metadata through IPC:

```typescript
// Main process
import { TagLib } from "taglib-wasm";
```

See [Platform Examples](docs/guide/platform-examples.md#electron) for full IPC
setup.

### Deno Compiled Binaries (Offline Support)

For Deno compiled binaries that need to work offline, you can embed the WASM
file:

```typescript
// 1. Prepare your build by copying the WASM file
import { prepareWasmForEmbedding } from "npm:taglib-wasm";
await prepareWasmForEmbedding("./taglib-web.wasm");

// 2. In your application, use the helper for automatic handling
import { initializeForDenoCompile } from "npm:taglib-wasm";
const taglib = await initializeForDenoCompile();

// 3. Compile with the embedded WASM
// deno compile --allow-read --include taglib-web.wasm myapp.ts
```

See the
[complete Deno compile guide](https://charleswiltgen.github.io/TagLib-Wasm/guide/deno-compile.html)
for more options including CDN loading.

`prepareWasmForEmbedding` and `initializeForDenoCompile` resolve a Deno main
module and file paths, so they belong to the Node/Deno entry: they are absent
from the `browser` condition, and a browser-targeted build reports them as
missing exports — the section below, "Bundle Size and Tree-Shaking", shows how
to get that as a TypeScript error instead of a bundler error. `isDenoCompiled`,
the `typeof Deno` probe under them, is exported by both: in a browser it answers
`false`.

For manual control:

```typescript
// Load embedded WASM in compiled binaries
const wasmBinary = await Deno.readFile(
  new URL("./taglib-web.wasm", import.meta.url),
);
const taglib = await TagLib.initialize({ wasmBinary });
```

Supplying `wasmBinary` selects the Emscripten backend (the bytes above are
`taglib-web.wasm`, its artifact). The WASI backend loads from a filesystem
path or URL instead — use `wasmUrl` with it.

## Quick Start

> **Import paths:** all runtimes use the npm package `taglib-wasm`; Deno can
> also install from JSR (`jsr:@charlesw/taglib-wasm`). Both are published for
> every release.

### Simple API

```typescript
import { applyTags, applyTagsToFile, readTags } from "taglib-wasm/simple";

// Read tags (string fields are arrays to support multi-value metadata)
const tags = await readTags("song.mp3");
console.log(tags.title?.[0], tags.artist?.[0], tags.album?.[0]);

// Apply tags and get modified buffer (in-memory)
const modifiedBuffer = await applyTags("song.mp3", {
  title: "New Title",
  artist: "New Artist",
  album: "New Album",
});

// Or update tags on disk (requires file path)
await applyTagsToFile("song.mp3", {
  title: "New Title",
  artist: "New Artist",
});
```

### High-Performance Batch Processing

```typescript
import { readMetadataBatch, readTagsBatch } from "taglib-wasm/simple";

// Process multiple files in parallel
const files = ["track01.mp3", "track02.mp3", /* ... */ "track20.mp3"];

// Read just tags (18x faster than sequential)
const tags = await readTagsBatch(files, { concurrency: 8 });

// Read complete metadata including cover art detection (15x faster)
const metadata = await readMetadataBatch(files, { concurrency: 8 });

// Real-world performance:
// Sequential: ~100 seconds for 20 files
// Batch: ~5 seconds for 20 files (20x speedup!)
```

### Full API

Choose the Full API for apps and utilities that need advanced metadata
management.

```typescript
import { TagLib } from "taglib-wasm";

// Initialize taglib-wasm
const taglib = await TagLib.initialize();

// Load audio file (automatically cleaned up when scope exits)
using file = await taglib.open("song.mp3");

// Update metadata (setters chain)
file.tag().setTitle("New Title").setArtist("New Artist");

// Save changes
file.save();
```

### Batch Folder Operations

Process entire music collections efficiently:

```typescript
import { findDuplicates, scanFolder, scanForAlbums } from "taglib-wasm";

// Scan a music library
const result = await scanFolder("/path/to/music", {
  recursive: true,
  onProgress: (processed, total, file) => {
    console.log(`Processing ${processed}/${total}: ${file}`);
  },
});
console.log(`Found ${result.items.length} audio files`);
console.log(
  `Successfully processed ${
    result.items.filter((i) => i.status === "ok").length
  } files`,
);

// Process results (narrow the ok/error union first)
for (const file of result.items) {
  if (file.status !== "ok") continue;
  console.log(
    `${file.path}: ${file.tags.artist?.[0]} - ${file.tags.title?.[0]}`,
  );
  console.log(`Duration: ${file.properties?.duration}s`);
}

// Find duplicates
const duplicates = await findDuplicates("/path/to/music", {
  criteria: ["artist", "title"],
});
console.log(`Found ${duplicates.length} groups of duplicates`);

// Group into albums with disc subdivisions (tags are authority, folder
// names are evidence)
const { albums, singles, unmatched } = await scanForAlbums("/path/to/music");
for (const album of albums) {
  console.log(
    `${
      album.albumArtist ?? ""
    } - ${album.album}: ${album.discs.length} disc(s)`,
  );
}
console.log(`${singles.length} singles, ${unmatched.length} unmatched`);
```

The disc-folder grammar (`discFolderInfo`) and the pure `groupAlbums` core are
Wasm-free — import them from the dedicated subpath in browser/UI contexts
(no TagLib runtime is loaded):

```typescript
import { discFolderInfo, groupAlbums } from "taglib-wasm/disc-folder";
```

`scanFolder`, `scanForAlbums`, `findDuplicates` and `exportFolderMetadata` read
and write a filesystem, so they are **Node.js/Bun/Deno-only**, and so is the
`taglib-wasm/folder` subpath that exports them: it declares no `browser`
`exports` condition, which makes a browser-targeted build fail loudly (esbuild:
`Could not resolve "node:fs/promises"`). That failure is deliberate — a browser
stub that threw at runtime would move the same mistake from build time to the
first call in production. In a browser, scan on a server and post the result:
`groupAlbums` and `discFolderInfo` are exported from both `taglib-wasm` and
`taglib-wasm/disc-folder` and run anywhere.

### Working with Cover Art

```typescript
import { applyCoverArt, readCoverArt } from "taglib-wasm/simple";

// Extract cover art
const coverData = await readCoverArt("song.mp3");
if (coverData) {
  await Deno.writeFile("cover.jpg", coverData);
}

// Set new cover art
const imageData = await Deno.readFile("new-cover.jpg");
const modifiedBuffer = await applyCoverArt("song.mp3", imageData, "image/jpeg");
// Save modifiedBuffer to file if needed
```

`coverData` and `imageData` are `Uint8Array`s; this snippet uses Deno's file API
— substitute your runtime's.

### Working with Ratings

```typescript
import { RatingUtils, TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
using file = await taglib.open("song.mp3");

// Read rating (normalized 0.0-1.0)
const rating = file.getRating();
if (rating !== undefined) {
  console.log(`Rating: ${RatingUtils.toStars(rating)} stars`);
}

// Set rating (4 out of 5 stars)
file.setRating(0.8);
file.save();
```

See the [Track Ratings Guide](https://charleswiltgen.github.io/TagLib-Wasm/guide/ratings.html)
for RatingUtils API and cross-format conversion details.

### Working with Chapters

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
using file = await taglib.open("audiobook.m4b");

// Read chapters (ordered by start time)
for (const ch of file.getChapters()) {
  console.log(`${ch.startTimeMs}–${ch.endTimeMs} ${ch.title} (${ch.source})`);
}

// Replace all chapters
file.setChapters([
  { startTimeMs: 0, title: "Intro" },
  { startTimeMs: 95_000, title: "Chapter 1" },
]);
file.save();
```

Chapters are read from ID3v2 `CHAP` frames (MP3) or, for MP4, a QuickTime
chapter track (preferred when present) or a Nero `chpl` atom — each chapter
reports its `source`. `setChapters()` supports MP3, ADTS/raw AAC and MP4; for MP4,
`mp4ChapterStyle` (`"quicktime"` default, `"nero"`, or `"both"`) selects which
structure(s) to write (the Nero atom is capped at 255 chapters). `endTimeMs` is
explicit for ID3v2 chapters and inferred for MP4 (the next chapter's start, or
the track duration for the last chapter).

### Working with Synchronized Lyrics and Event Timing

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
using file = await taglib.open("karaoke.mp3");

// SYLT: timed lyrics (one entry per frame)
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

// ETCO: timed events (one frame per tag)
file.setEventTimingCodes({
  timestampFormat: "ms",
  events: [
    { timeMs: 0, type: "introStart" },
    { timeMs: 2_000, type: "audioEnd" },
  ],
});
file.save();
```

`getSynchronizedLyrics()` returns `SynchronizedLyrics[]` in file order;
`setSynchronizedLyrics([])` clears every SYLT frame. `getEventTimingCodes()`
returns `EventTimingCodes | null`; `setEventTimingCodes(null)` removes the
frame. Predefined `SyltType` / `EtcoEventType` names are used for known values,
and custom ETCO event codes read back as numbers. Both APIs are MP3/ADTS AAC
only and throw `UnsupportedFormatError` elsewhere. See the
[Synchronized Lyrics & Timing Guide](https://charleswiltgen.github.io/TagLib-Wasm/guide/synchronized-frames.html)
for the full type shapes.

### Broadcast metadata (BWF `bext` / iXML)

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
using file = await taglib.open("recording.wav");

const bext = file.getBext(); // parsed EBU 3285 bext chunk, or undefined
console.log(bext?.description, bext?.timeReferenceSamples, bext?.codingHistory);
console.log(file.getIxml()); // raw iXML string, or undefined

file.setBext({
  ...bext!,
  description: "Updated",
  version: 2,
  loudnessValueDb: -16,
});
file.setIxml("<BWFXML>…</BWFXML>");
file.save();
```

`getBext()` / `setBext()` (WAV and FLAC only) parse and serialize the BWF
Broadcast Audio Extension chunk; `getBextData()` / `setBextData()` expose the
raw chunk bytes for vendor extensions or malformed chunks, and `setBextData(null)`
removes the chunk. iXML is passed through verbatim as a string
(`setIxml(null)` removes it). The `bext` v2 loudness fields are EBU R128-style
measurements, distinct from ReplayGain tags. `bwf.decodeBext` / `bwf.encodeBext`
are also exported for working with raw `bext` bytes directly.

### Raw ID3v2 Frames (Escape Hatch)

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
using file = await taglib.open("song.mp3");

// Escape hatch: read/write raw ID3v2 frame bytes by ID (MP3/ADTS AAC)
const frames = file.getId3v2Frames("TXXX"); // [{ id, data, flags? }]
const rgadBody = new Uint8Array([/* raw frame body bytes */]);
file.setId3v2Frames("RGAD", [rgadBody]); // replaces ALL RGAD frames
file.removeId3v2Frames("NCON"); // removes every NCON frame
file.save();
```

`data` is the frame body without the 10-byte header; the caller owns the body
encoding. Bytes round-trip verbatim for frames TagLib does not model. For
TagLib-modeled IDs (`TIT2`, `APIC`, …): typed getters see a raw write only
after `save()`, which re-reads the handle from the bytes it wrote; bytes may be
normalized by that save or a later one; and raw reads report the live tag,
including pending typed edits and pending raw writes, identically on both
backends. A pending raw write to a frame ID wins over typed mutations of that
same ID until that raw frame is removed or the file is saved: typed property
writes and clears targeting the ID are ignored, and structured channels that
replace its ID (ratings/POPM, `setPictures()`/`removePictures()`/APIC,
chapters/CHAP, synchronized lyrics/SYLT, event timing codes/ETCO) are ignored
too. `addPicture()` is deliberately additive and still appends beside a pending
raw APIC frame. Frames parsed from disk as unknown (encrypted or compressed)
are not pending raw writes. TagLib always blanks frame header flags when
re-rendering a frame, so an unrelated save of a file that still carries such a
frame is refused before writing — its semantics cannot be preserved. Remove or
replace it with `setId3v2Frames()` or an explicit typed write or clear to that
field, which replaces the unreadable frame with the typed frame; a COMM-backed
edit only replaces an unreadable COMM whose description it can prove matches,
never an unidentified encrypted COMM. Frames with
compression/encryption flags are not supported for write (writes emit zero
flags). `flags` exists on the returned frames for forward compatibility, but
reads never populate it today — TagLib always blanks header flags when
re-rendering a frame. On both backends, a raw write to an ID3v1-mapped frame ID
(`TIT2`, `TPE1`, `TALB`, `COMM`, `TCON`, `TDRC`, `TRCK`) suspends the usual
ID3v1↔ID3v2 duplicate-sync on `save()` until the raw frame is removed or the
file is saved.

### Container Format and Codec Detection

```typescript
import { readProperties } from "taglib-wasm/simple";

// Get detailed audio properties including container and codec info
const props = await readProperties("song.m4a");

console.log(props.containerFormat); // "MP4" (container format)
console.log(props.codec); // "AAC", "ALAC", "AC-3", … (compressed media format)
console.log(props.isLossless); // false for AAC, true for ALAC
console.log(props.bitsPerSample); // 16 for most formats
console.log(props.bitrate); // 256 (kbps)
console.log(props.bitrateMode); // "CBR" | "VBR" | "ABR" | undefined (MP3 only)
console.log(props.sampleRate); // 44100 (Hz)
console.log(props.duration); // 180 (duration in seconds)
```

For Opus files, `audioProperties()` additionally exposes `outputGainDb` — the
OpusHead output gain in decibels (RFC 7845). Players apply this unconditionally;
it is separate from, and stacks with, ReplayGain / R128 tags, and is almost
always `0`.

For MP3/ADTS AAC streams, `audioProperties().mpeg` carries the Xing/Info/VBRI
header and, when present, the LAME extension (`MpegAudioProperties`,
`LameExtension`):

```typescript
const props = file.audioProperties();
console.log(props?.mpeg?.header); // "xing" | "info" | "vbri"
console.log(props?.mpeg?.totalFrames, props?.mpeg?.totalBytes);
console.log(props?.mpeg?.lame?.encoder); // e.g. "LAME3.100"
console.log(props?.mpeg?.lame?.encoderDelay); // gapless delay, samples
console.log(props?.mpeg?.lame?.encoderPadding); // gapless padding, samples
console.log(props?.mpeg?.lame?.trackGainDb); // stream-level ReplayGain, if written
```

LAME's stream ReplayGain is separate from tag-level `REPLAYGAIN_*` properties
(RVA2/TXXX/APE) and is not merged into them. Only `LAME`/`L3.9` version strings
are surfaced (matching Mutagen); tags written by other encoders with the same
layout, such as FFmpeg's `Lavf`, are reported as absent. `mpeg` is absent when
the stream has no recognized header (for example, many CBR MP3s) and for every
non-MPEG container.

Container format vs Codec:

- **Container format** – How audio data and metadata are packaged (e.g., MP4, OGG)
- **Codec** – How audio is compressed/encoded (e.g., AAC, Vorbis)

Supported formats:

- **MP4 container** (.mp4, .m4a) – Can contain AAC, ALAC, AC-3, E-AC-3, DTS, FLAC, or Opus
- **OGG container** (.ogg) – Can contain Vorbis, Opus, FLAC, or Speex
- **MP3** – Both container and codec (lossy)
- **FLAC** – Both container and codec (lossless)
- **WAV** – Container for PCM (uncompressed) audio
- **AIFF** – Container for PCM (uncompressed) audio

## Documentation

**[View Full Documentation](https://charleswiltgen.github.io/TagLib-Wasm/)**

### Getting Started

- [Installation Guide](https://charleswiltgen.github.io/TagLib-Wasm/guide/installation.html)
- [Quick Start Tutorial](https://charleswiltgen.github.io/TagLib-Wasm/guide/quick-start.html)
- [All Examples](https://charleswiltgen.github.io/TagLib-Wasm/guide/examples.html)

### Guides

- [API Reference](https://charleswiltgen.github.io/TagLib-Wasm/api/)
- [Folder API](https://charleswiltgen.github.io/TagLib-Wasm/api/folder-api.html)
- [Property Map](https://charleswiltgen.github.io/TagLib-Wasm/api/property-map.html)
- [Tag Name Constants](https://charleswiltgen.github.io/TagLib-Wasm/api/tag-constants.html)
- [Performance Guide](https://charleswiltgen.github.io/TagLib-Wasm/concepts/performance.html)
- [Memory Management](https://charleswiltgen.github.io/TagLib-Wasm/concepts/memory-management.html)
- [Runtime Compatibility](https://charleswiltgen.github.io/TagLib-Wasm/concepts/runtime-compatibility.html)
- [Album Processing Guide](https://charleswiltgen.github.io/TagLib-Wasm/guide/album-processing.html)
- [Folder Operations](https://charleswiltgen.github.io/TagLib-Wasm/guide/folder-operations.html)
- [Codec Detection](https://charleswiltgen.github.io/TagLib-Wasm/guide/codec-detection.html)
- [Deno Compile](https://charleswiltgen.github.io/TagLib-Wasm/guide/deno-compile.html)
- [Platform Examples](https://charleswiltgen.github.io/TagLib-Wasm/guide/platform-examples.html)
- [Working with Cover Art](https://charleswiltgen.github.io/TagLib-Wasm/guide/cover-art.html)
- [Track Ratings](https://charleswiltgen.github.io/TagLib-Wasm/guide/ratings.html)
- [Chapters](https://charleswiltgen.github.io/TagLib-Wasm/guide/chapters.html)
- [Synchronized Lyrics & Timing](https://charleswiltgen.github.io/TagLib-Wasm/guide/synchronized-frames.html)
- [Broadcast Metadata (BWF bext / iXML)](https://charleswiltgen.github.io/TagLib-Wasm/guide/broadcast-metadata.html)
- [Cloudflare Workers](https://charleswiltgen.github.io/TagLib-Wasm/advanced/cloudflare-workers.html)
- [Error Handling](https://charleswiltgen.github.io/TagLib-Wasm/concepts/error-handling.html)
- [Contributing](.github/CONTRIBUTING.md)
- [AI Agent Documentation](AGENTS.md)

## Supported Formats

`taglib-wasm` is designed to support all formats supported by TagLib. The
authoritative list is the [`SUPPORTED_FORMATS`](src/errors/base.ts) constant
(the names `getFormat()` answers):

- **.mp3** – ID3v2 and ID3v1 tags
- **.aac** – ADTS / raw AAC streams (ID3v2 metadata, read through the MPEG reader)
- **.m4a/.mp4** – MPEG-4/AAC metadata for AAC and Apple Lossless audio
- **.flac** – Vorbis comments and audio properties (plus BWF `bext`/iXML)
- **.ogg** – Ogg container: Vorbis with full metadata support, plus FLAC-in-Ogg
  and Speex
- **.wav** – INFO chunk metadata, plus BWF `bext` and iXML
- **Additional formats** – Opus, AIFF (`.aiff`/`.aif`), WMA (`.wma`, the ASF
  container), APE, WavPack (`.wv`), Musepack (`.mpc`), TrueAudio (`.tta`), DSD
  (`.dsf`/`.dff`), Shorten (`.shn`), the tracker modules
  (`.mod`/`.s3m`/`.it`/`.xm`), and Matroska (`.mka`/`.mkv`/`.webm`)

These open and report their format on both backends. One difference remains: on
Emscripten, `audioProperties().containerFormat` and `.codec` still report
`"unknown"` for the formats its sniffer cannot place (APE, DSF, DSDIFF, MPC,
SHN, and the tracker modules) — their tags and remaining properties load.

## Performance and Best Practices

### Batch Processing for Multiple Files

When processing multiple audio files, use the optimized batch APIs for better performance:

```typescript
import { readMetadataBatch, readTagsBatch } from "taglib-wasm/simple";

// Processing files one by one (can take 90+ seconds for 19 files)
for (const file of files) {
  const tags = await readTags(file); // Re-initializes for each file
}

// Batch processing (10-20x faster)
const result = await readTagsBatch(files, {
  concurrency: 8, // Process 8 files in parallel
  onProgress: (processed, total) => {
    console.log(`${processed}/${total} files processed`);
  },
});

// Read complete metadata in one batch
const metadata = await readMetadataBatch(files, { concurrency: 8 });
```

**Performance comparison for 19 audio files:**

- Sequential: ~90 seconds (4.7s per file)
- Batch (concurrency=4): ~8 seconds (11x faster)
- Batch (concurrency=8): ~5 seconds (18x faster)

### Smart Partial Loading

Reading a large `File` loads only the header and footer windows by default
(1 MiB at the start, 128 KiB at the end); a file whose metadata overruns them,
or whose windows cannot establish its audio geometry and trailer metadata (for
example an MPEG file without a Xing/Info/VBRI header and a verified next frame
header, an Ogg file whose footer cuts into the final page, an MP4 file whose
top-level media atom headers fall in the gap, or a footer window too small to
prove an ID3v1 block's trailer: under 128 bytes, or under 160 bytes when
ID3v1 is present and an APEv2 footer ahead of it cannot be probed), falls back
to a full read. For a 500MB file that means roughly 1.1MB of file data in
memory instead of 500MB.

```typescript
// Read-only: only the header/footer window is read from the File
using file = await taglib.open(fileInput);

// Editing needs the bytes in memory: turn partial loading off
using editable = await taglib.open(fileInput, { partial: false });
editable.tag().setTitle("New Title");
editable.save();
const updated = editable.getFileBuffer();
```

A WASI path open (`taglib.open("/music/track.flac")` on Node.js, Bun or Deno)
seeks through the file for its tags and ignores `partial` and the window sizes
unless the path takes the host-buffer fallback (for example a POSIX path with
`..` or a backslash), where the partial windows do apply.
A full handle saves in place with `save()` and can write a different path with
`saveToFile()`. It saves the live TagLib file object directly (a path-backed
WASI handle detaches into private bytes first), renders it, and writes the
result — in place through a verified temporary sibling, or to a different
destination with the source left untouched. The commit step is synchronous: the
destination is canonicalized with filesystem-faithful realpath, its identity,
link count and current mode are revalidated immediately before the rename (or
the verified-descriptor write-through for hard links), and the current mode is
applied to the temporary file, so no await separates those checks from the
commit. A partially loaded handle saves with `saveToFile()`: it re-reads the
complete source, replays the edits the handle accepted onto a fresh full
handle, and publishes the result the same way.
A successful save settles the handle to the rendered bytes using the identity
the publisher committed; a failure after rendering invalidates the handle, and
later saves reject until it is reopened. `save()` and `getFileBuffer()` throw
`FileOperationError` on a partial handle because only its windows are in
memory. Partial loading applies when the metadata is provably inside the
windows and their real positions and file length establish every measurement
and trailer: MP4 (faststart, with the top-level media atom headers observable),
FLAC (with its metadata chain and any trailer inside the windows), Ogg (all
codec header packets in the header window and a complete final page in the
footer), and MPEG with a Xing/Info/VBRI header whose first frame chains to a
verified next frame header inside the window. Other files load in full.

### Runtime Optimization Tiers

taglib-wasm auto-selects the fastest available backend — no configuration needed:

| Environment              | Backend           | How it works                                                                                           | Performance |
| ------------------------ | ----------------- | ------------------------------------------------------------------------------------------------------ | ----------- |
| **Node.js / Bun / Deno** | WASI (auto)       | Seek-based filesystem I/O; reads only headers and tags                                                 | Fastest     |
| **Browsers / Workers**   | Emscripten (auto) | Buffer-based: a header/footer window for a `File` by default, the whole file with `{ partial: false }` | Baseline    |

On Node.js, Bun, and Deno you get WASI automatically — nothing to configure.
A WASI path open is already seek-based, so the `partial` window options apply
to a `File` and to path opens on the Emscripten backend (and to a WASI path that
falls back to host-buffer I/O); see the
[Performance Guide](https://charleswiltgen.github.io/TagLib-Wasm/concepts/performance.html#smart-partial-loading).

### Bundle Size and Tree-Shaking

The barrel (`taglib-wasm`) pulls in only what you import: every bundler tested
here tree-shakes to leaf granularity, so the Folder and Web APIs stay out unless
you use them. Measured from a packed
tarball of this repository's build (`npm pack` → `npm install <tarball>`),
minified ES2022 ESM bundles on Node 24.21.0 with esbuild 0.28.2, rollup 4.63.3,
vite 8.3.0 and webpack 5.111.1. Figures are minified JavaScript bytes — the
~700 KB Wasm binary is loaded at runtime and is not part of the bundle in any
scenario below.

Each row is a one-file app whose whole body is that import plus the call the row
names, keeping the imported function reachable (`globalThis.__app = { … }`).
Where a build splits its output into several files, the figure is the total of
every JavaScript chunk it emits. Exact invocations, so the table can be
reproduced:

- **esbuild 0.28.2** – `esbuild <app> --bundle --minify --format=esm
  --target=es2022 --platform=browser --external:module` for the browser
  column; the same with `--platform=node` and no `--external` for the Node
  column. The `--external` matches the dynamic `import("module")` in
  `dist/taglib-wrapper.js`. (`--external` takes a colon, not `=`.)
- **rollup 4.63.3** – `input: <app>`, plugins `@rollup/plugin-node-resolve`
  (`{ browser: true, exportConditions: ["browser", "default"] }` for the browser
  column, default options for the Node column) and `@rollup/plugin-terser`,
  output `{ format: "esm", inlineDynamicImports: true }`.
- **vite 8.3.0** – A real app build: `index.html` plus a
  `<script type="module">` pointing at the entry, `build.minify: "esbuild"`,
  `target: "es2022"`. Vite builds for the browser; the figures below that name
  the `node` condition instead add `resolve.conditions: ["node"]`.
- **webpack 5.111.1** – The app package declares `"type": "module"`;
  `mode: "production"`, `target: "web"`, `externals: { module: "module" }`,
  `experiments: { topLevelAwait: true }` (the app calls the API at top level).
  `target: "web"` alone fails on the `import("module")` inside
  `dist/taglib-wrapper.js`.

| Consumer app                          | esbuild (browser)¹ | rollup (browser)¹ | vite (app) | webpack (web)² | esbuild (Node)³ | rollup (Node)³ |
| ------------------------------------- | ------------------ | ----------------- | ---------- | -------------- | --------------- | -------------- |
| `taglib-wasm` — `TagLib.initialize()` | 84,983             | 82,248            | 87,962     | 85,889         | 152,363         | 141,705        |
| `taglib-wasm/simple` — `getTagLib()`  | 84,705             | 82,511            | 87,696     | 86,713         | 153,370         | 142,088        |
| `taglib-wasm/folder` — `scanFolder`⁴  | —                  | 145,454⁴          | 154,848⁴   | —              | 156,868         | 145,454        |

¹ the `browser` `exports` condition. ² `target: "web"`. ³ the Node `exports`
condition. ⁴ Node-only entry — see below.

**`./folder` is Node-only.** The subpath declares no `browser` export condition
because `scanFolder` and friends read and write a filesystem, so a
browser-targeted build resolves the Node-oriented graph and fails: esbuild
`--platform=browser` reports `Could not resolve "node:fs/promises"`, and webpack
`target: "web"` fails with three errors (`node:buffer`, `node:fs/promises`,
`node:fs`). That outcome is the design: a build error beats a stub that throws
on the first call in production. If the same cells were reachable they would
come from shimming Node builtins into a bundle that cannot work — which is
exactly what vite and rollup did before the condition was declared. `./rating`
and `./disc-folder` are pure JavaScript and build for either target. In a
browser, scan on a server and post the result; the pure
`groupAlbums` / `discFolderInfo` half is exported from `taglib-wasm` and
`taglib-wasm/disc-folder` and runs anywhere.

**`./web` builds for the browser.** It declares a `browser` condition, so a
browser-targeted build resolves an Emscripten-only build of that entry and pulls
**`taglib-web.wasm` alone** – Measured with the vite invocation above on
`pictureToDataURL` from `taglib-wasm/web`: one 691,553-byte Wasm asset, where
the vite build on the `node` condition instead emits both `taglib-web.wasm` and
`taglib-wasi.wasm` (1,464,029 bytes of assets for a call that needs neither
engine). The browser build is a pre-bundled file like `index.browser.js`, so it
barely tree-shakes: that call is 86,179 bytes in the vite app build and 83,663
under the esbuild browser column, against 205 bytes under esbuild's Node column —
and importing any pure helper from the barrel costs ~85 KB there too. Rollup is
the exception: it shakes the pre-bundled file down to 784 bytes, though still
not to the 210-byte leaf its Node column reaches. That granularity is a property
of the pre-bundled browser entries, not of this subpath.

**TypeScript resolves the same condition.** A browser consumer gets the matching
type surface only if TypeScript is told about it — in `tsconfig.json`:

```json
{
  "compilerOptions": {
    "moduleResolution": "bundler",
    "customConditions": ["browser"]
  }
}
```

With that condition, `dist/index.browser.d.ts` is the declaration file used, so
`import { scanFolder } from "taglib-wasm"` is a compile error naming the missing
export (`TS2305: Module '"taglib-wasm"' has no exported member 'scanFolder'`)
instead of a bundler error — and importing `bwf`, `groupAlbums`,
`discFolderInfo`, or any type (including `FolderScanResult`) compiles. Without
`customConditions`, TypeScript reads the Node declarations from
`dist/index.d.ts` while the bundler still ships `dist/index.browser.js`; that
mismatch is what produced the original silent failure.

**Bundler interop.** `dist/taglib-wrapper.js` — the Emscripten glue — contains a
dynamic `import("module")`, and browser targets have no such builtin, so the
two targets need one line each: esbuild `--external:module`, webpack
`externals: { module: "module" }` (webpack `target: "web"` alone fails on it).
Rollup needs nothing extra; vite externalizes it for the browser with a warning.
The `browser` condition itself is resolved by default by esbuild
(`--platform=browser`), vite, and webpack (`target: "web"`); rollup needs
`nodeResolve({ browser: true, exportConditions: ["browser", "default"] })`.

**The barrel is not a tax.** Adding an API to an import that already loads the
engine costs only that API. Against the `taglib-wasm` row above (esbuild, Node
column): adding `scanFolder` costs **4,386 bytes** and adding
`pictureToDataURL` costs **187 bytes**, because neither drags in the rest of the
Folder or Web module tree.

**The browser barrel's export list is already paid for.** The browser entry is a
pre-bundled file, so a consumer of the barrel downloads the whole file whatever
it imports; adding the pure `bwf` / `groupAlbums` / `discFolderInfo` exports to
that file's export list therefore costs nothing measurable. Bundling
`import { TagLib }` against the entry with and without those three export names
gives identical bytes under esbuild and rollup and only a few bytes more under
vite. Nothing else moved: the Folder and Web APIs are still reached only when
imported, and the Node entries are unchanged.

**Entry-point choice is not a size lever.** `taglib-wasm` and
`taglib-wasm/simple` differ by about a kilobyte either way — in a browser bundle
`simple` is 278 bytes _smaller_, on Node 1,007 bytes _larger_, because
`getTagLib()` reaches the full `TagLib` class through a dynamic import. Pick by
API surface. The lever that does matter is the `browser` export condition: a
browser-targeted bundle is ~85 KB where a Node-targeted one is ~152 KB.

**`"sideEffects": false`** is set in `package.json`, so a bundler may drop any
module whose exports go unused. Before that field, importers of the sub-entries
paid ~17 KB for property-metadata tables that were kept only because module-level
table building looked impure; those bundles are now a few hundred bytes or less.
Measured on the **`node` condition** — esbuild `--platform=node`, rollup with
default `node-resolve` options, and vite's app build with
`resolve.conditions: ["node"]` — the combination under which all four apps build
under every bundler:

| Consumer app                                                   | esbuild off → on  | rollup off → on   | vite off → on     |
| -------------------------------------------------------------- | ----------------- | ----------------- | ----------------- |
| `import "taglib-wasm/web"` (uses nothing)                      | 17,224 → 0        | 16,428 → 1        | 17,328 → 711      |
| `import "taglib-wasm/folder"` (uses nothing)                   | 17,428 → 0        | 16,479 → 1        | 17,669 → 711      |
| `pictureToDataURL` from `taglib-wasm/web`                      | 17,428 → 205      | 16,637 → 210      | 17,540 → 923      |
| `import { TagLib } from "taglib-wasm"`, referenced by `typeof` | 144,582 → 143,579 | 133,090 → 133,039 | 141,847 → 141,456 |

## Runtime Compatibility

`taglib-wasm` works across all major JavaScript runtimes:

| Runtime                | Status  | Installation              | Notes                                                                                                                                           |
| ---------------------- | ------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Node.js**            | Full    | `npm install taglib-wasm` | TypeScript via tsx                                                                                                                              |
| **Bun**                | Partial | `bun add taglib-wasm`     | Import + init verified; covered by `pnpm run test:bun` and the cross-runtime smoke                                                              |
| **Deno**               | Full    | `npm:taglib-wasm`         | Native TypeScript                                                                                                                               |
| **Browser**            | Full    | Via bundler               | Full API support                                                                                                                                |
| **Cloudflare Workers** | Full    | `npm install taglib-wasm` | Buffer-based (Emscripten) with a statically imported `taglib-web.wasm`; no filesystem. See [Workers guide](docs/advanced/cloudflare-workers.md) |
| **Electron**           | Node.js | `npm install taglib-wasm` | Main process; renderer via IPC                                                                                                                  |

## Known Limitations

- **Memory Usage (browsers)** – By default a `File` reads only the
  header/footer window through `File.slice()`, falling back to the whole file
  when the metadata overruns that window, the windows cannot establish the
  audio geometry/trailer state, or the format's metadata cannot be proven to
  fit. A partially loaded handle saves with `saveToFile()` (in place
  or to a different destination: the complete source is re-read and the
  accepted edits replayed onto a fresh full handle), but cannot hand back its
  bytes or use `save()`: `getFileBuffer()`
  and `save()` throw `FileOperationError`, so open with `{ partial: false }`
  when you need the edited bytes in memory. A save targeting a hard-linked
  file is rewritten in place through its shared inode via a descriptor whose
  identity is verified first (non-atomic by design) so every link sees the
  edit.
  On Node.js/Deno, a WASI path open seeks through the file instead and ignores
  the window options unless the path takes the host-buffer fallback (for
  example a POSIX path with `..` or a backslash). See the
  [Performance Guide](https://charleswiltgen.github.io/TagLib-Wasm/concepts/performance.html#smart-partial-loading).
- **ASF multi-value attribute order** – TagLib 2.3.1's ASF serializer rotates
  multi-value attributes when a header-object order separates their buckets.
  Representable orders round-trip in order; an order that cannot be represented
  is refused before any byte is written (`FileOperationError`) rather than
  silently reordered.
- **Concurrent Access** – Not thread-safe (JavaScript single-threaded nature
  mitigates this)

## Contributing

Contributions are welcome! Please read our [Contributing Guide](.github/CONTRIBUTING.md)
for details on our code of conduct and the process for submitting pull requests.

## License

This project uses dual licensing:

- **TypeScript/JavaScript code** – MIT License (see [LICENSE](LICENSE))
- **WebAssembly binaries (taglib-web.wasm, taglib-wasi.wasm)** – LGPL-2.1-or-later
  (inherited from TagLib; the compliance and relinking notes ship in [NOTICE](NOTICE))

The TagLib library is dual-licensed under LGPL/MPL. When compiled to
WebAssembly, the resulting binary must comply with LGPL requirements. This
means:

- You can use taglib-wasm in commercial projects
- If you modify the TagLib C++ code, you must share those changes
- You must provide a way for users to relink with a modified TagLib

For details, see [NOTICE](NOTICE) and the LGPL text it ships with
([legal/COPYING.LGPL](legal/COPYING.LGPL)) — both travel with the published
package — and
[TagLib's COPYING.LGPL](https://github.com/taglib/taglib/blob/master/COPYING.LGPL);
this repository vendors TagLib as a git submodule at `lib/taglib`, so that path
belongs to the submodule rather than to this tree.

## Acknowledgments

- [TagLib](https://taglib.org/) – Excellent audio metadata library
- [Emscripten](https://emscripten.org/) – WebAssembly compilation toolchain
- [WASI](https://wasi.dev/) – WebAssembly System Interface for server-side runtimes
