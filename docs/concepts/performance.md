# Performance Guide

This guide covers performance optimization techniques and best practices for
TagLib-Wasm.

## 🚀 Quick Performance Wins

### Use Batch Processing (10-20x Faster)

Batch processing speeds up multi-file work more than any other change:

```typescript
// ❌ SLOW: Sequential processing (~90 seconds for 19 files)
for (const file of files) {
  const tags = await readTags(file);
}

// ✅ FAST: Batch processing (~5 seconds for 19 files - 18x faster!)
const results = await readTagsBatch(files, { concurrency: 8 });
```

### Performance at a Glance

| Task                      | Method                | Performance         | Best For           |
| ------------------------- | --------------------- | ------------------- | ------------------ |
| Process album (20 tracks) | `readMetadataBatch()` | ~5s (20x faster)    | Complete metadata  |
| Read tags from 100 files  | `readTagsBatch()`     | ~25s (19x faster)   | Tags only          |
| Scan music library        | `scanFolder()`        | 2-4s per 1000 files | Directory scanning |
| Single file               | `readTags()`          | 2-5ms               | One-off operations |

### Optimal Settings by System

```typescript
import { readTagsBatch } from "taglib-wasm/simple";

const files = ["song.mp3", "album.mp3", "concert.mp3"];

// SSD/Fast disk
const ssdResults = await readTagsBatch(files, { concurrency: 12 });

// HDD/Network drive
const hddResults = await readTagsBatch(files, { concurrency: 6 });

// Default (works well for most systems)
const defaultResults = await readTagsBatch(files, { concurrency: 8 });
```

## Table of Contents

- [Performance Best Practices](#performance-best-practices)
- [Memory Management](#memory-management)
- [Smart Partial Loading](#smart-partial-loading)
- [Processing Optimization](#processing-optimization)
- [Batch Operations](#batch-operations)
- [Runtime-Specific Optimizations](#runtime-specific-optimizations)
- [Benchmarking](#benchmarking)
- [Performance Tips](#performance-tips)

## Performance Best Practices

### 1. Always Use Batch APIs for Multiple Files

```typescript
import { readMetadataBatch, readTagsBatch } from "taglib-wasm/simple";

// Process entire album at once
async function processAlbum(albumFiles: string[]) {
  const metadata = await readMetadataBatch(albumFiles, {
    concurrency: 8, // Process 8 tracks simultaneously
  });

  return metadata.items
    .filter((item) => item.status === "ok")
    .map(({ data }) => ({
      title: data.tags.title?.[0],
      duration: data.properties?.duration,
      hasCoverArt: data.hasCoverArt,
    }));
}
```

### 2. Choose the Right Concurrency

- **Local SSD**: 8-16 concurrent operations
- **Network/HDD**: 4-8 concurrent operations
- **Cloud storage**: 6-10 concurrent operations
- **Memory limited**: 2-4 concurrent operations

### 3. Initialize Once, Reuse Many Times

```typescript
// ❌ BAD: Initializing for each operation
async function processManyFiles(files: string[]) {
  for (const file of files) {
    const taglib = await TagLib.initialize(); // Wasteful!
    // ...
  }
}

// ✅ GOOD: Initialize once, reuse
const taglib = await TagLib.initialize();
async function processManyFiles(files: string[]) {
  for (const file of files) {
    // Reuse taglib instance
  }
}
```

## Memory Management

### Memory Configuration

`taglib-wasm` manages Wasm memory automatically — the module grows its heap as
needed, so there are no memory knobs to tune. Initialize once and reuse the
instance:

```typescript
const taglib = await TagLib.initialize();
```

### Memory Usage Patterns

Understanding memory usage helps optimize performance:

```typescript
// Memory usage breakdown:
// - Base Wasm module: ~2-4MB
// - Per file overhead: ~2x file size
// - Peak usage during save: ~3x file size

function estimateMemoryUsage(fileSizeMB: number): {
  minimum: number;
  peak: number;
} {
  const baseOverhead = 4; // MB
  const fileOverhead = fileSizeMB * 2;
  const peakOverhead = fileSizeMB * 3;

  return {
    minimum: baseOverhead + fileOverhead,
    peak: baseOverhead + peakOverhead,
  };
}

// Example: 10MB MP3 file
// Minimum: 4MB + 20MB = 24MB
// Peak: 4MB + 30MB = 34MB
```

### Memory Pooling

Reuse TagLib instances for better performance:

```typescript
class TagLibPool {
  private instance: TagLib | null = null;
  private initPromise: Promise<TagLib> | null = null;

  async getInstance(): Promise<TagLib> {
    if (this.instance) {
      return this.instance;
    }

    if (!this.initPromise) {
      this.initPromise = TagLib.initialize();
    }

    this.instance = await this.initPromise;
    return this.instance;
  }
}

// Global pool
const pool = new TagLibPool();

// Usage
async function processFile(buffer: Uint8Array) {
  const taglib = await pool.getInstance();
  using file = await taglib.open(buffer);
  // Process...
}
```

## Smart Partial Loading

### Overview

Large audio files are mostly audio. TagLib-Wasm can read only the header and
footer windows, where the metadata lives, instead of the whole file — the win
is memory, not tag functionality.

### How It Works

Audio metadata is typically stored in specific locations:

- **Header (first 1MB)**: ID3v2 tags (MP3), FLAC metadata blocks, MP4 atoms
- **Footer (last 128KB)**: ID3v1 tags (MP3), APE tags

For a 500MB audio file that fits the partial-loading rules, Smart Partial Loading:

- **Without**: Loads all 500MB into memory
- **With**: Loads only ~1.1MB (1MB header + 128KB footer)
- **Performance gain**: ~450x less memory usage

Files that cannot be windowed (see Limitations) fall back to a full load, so the
saving applies only to eligible files.

### Usage

```typescript
// Read-only: a File larger than the windows loads only the window
using file = await taglib.open(fileInput, {
  maxHeaderSize: 2 * 1024 * 1024, // 2MB header
  maxFooterSize: 256 * 1024, // 256KB footer
});
console.log(file.tag().title);

// Editing needs the bytes in memory
using editable = await taglib.open(fileInput, { partial: false });
editable.tag().setTitle("New Title");
editable.save();
const updated = editable.getFileBuffer();
```

### Supported Environments

The window applies to:

- **Browser `File`**: `File.slice()` reads the two windows
- **A path on the Emscripten backend**: one ranged read covers both windows
- **A path on WASI** (Node.js, Bun, Deno): the handle seeks through the file for
  its tags instead; `partial` and the window sizes are ignored unless the path
  takes the host-buffer fallback (for example a POSIX path with `..` or a
  backslash), where the partial windows apply
- **Buffers and `ArrayBuffer`s**: always loaded in full, so there is no benefit

### What the Window Saves

For an eligible file the data kept in memory is capped at about 1.1MB
regardless of file size — roughly 450x less than a full read of a 500MB file.
Raising the window sizes raises that cap, and never by more than the windows
themselves. A file that falls back to a full load is not capped.

### Smart Save Behavior

A full handle saves its live TagLib object directly (a path-backed WASI handle
detaches into private bytes first). A partial handle keeps only the metadata
windows in memory: `saveToFile()` re-reads the complete source, replays the
edits the handle accepted onto a fresh full handle, and writes the result.
Saving **in place** (no `path`) replaces the source through a verified
temporary sibling; saving to a **different destination** leaves the source
untouched. The commit is synchronous (no await between the final identity,
link-count and mode checks and the rename or verified-descriptor write-through),
and a permission change made before that final check is carried onto the temp
sibling. `save()` (`SAVE_REFUSED`) and `getFileBuffer()` (`INVALID_ARGUMENT`) still throw
because the middle of the file is not in memory.

```typescript
// File input: the complete source is re-read, then written to the destination
using file = await taglib.open(fileInput);
file.tag().setTitle("New Title");
await file.saveToFile("/music/large-edited.mp3");

// Path input (Emscripten backend): in place replaces the source through a
// verified temporary sibling
using pathFile = await taglib.open("/music/large.mp3");
pathFile.tag().setTitle("New Title");
await pathFile.saveToFile();
```

A full save renders the live object; a partial save replays the accepted edits
onto a fresh full handle opened over the complete source. A save-as never
modifies the source as a side effect. After any successful save the handle
reports the representation it just wrote; an intentionally lossy export (for
example `{ id3v2Version: 3 }`) therefore reads back normalized.

### Best Practices

1. **Use it for reads**: a `File` larger than the windows is windowed by
   default when the format is eligible; files that cannot be windowed are read
   in full.
2. **Budget the window, not the file**: when the window applies, the default
   memory cost is about 1.1MB; a full-load fallback reads the whole file.
3. **Use `saveToFile()` for partial handles**: it re-reads the complete source
   and writes the result. `save()` and `getFileBuffer()` throw when only the
   windows are in memory, so use `{ partial: false }` when you need the bytes.

Files no larger than the windows load in full and never become partial.

### Limitations

1. **Hard links are written through**: replacing a hard-linked file atomically
   would split its links, so a save targeting a source with extra links writes
   through the shared inode through a descriptor whose identity is verified
   first instead. That preserves every link but is non-atomic by design; a
   hard link added just before a rename commit is refused instead.
2. **Not for streaming**: requires random access to the file.
3. **Format dependent**: partial loading applies when a container walker can
   prove the metadata sits inside the windows and the windows establish the
   real measurements and trailer state: MP4 (faststart, with the top-level
   media atom headers observable), FLAC, Ogg (all codec header packets in the
   header window and a complete final page in the footer), and MPEG with a
   Xing/Info/VBRI header whose first frame chains to a verified next frame
   header in the window. A file whose metadata overruns the windows, an MPEG
   without declared geometry and that next frame header, an Ogg whose footer
   cuts the final page, a footer smaller than 128 bytes (or smaller than 160
   when an ID3v1 block must be probed for an APEv2 tag ahead of it), or an
   unknown format is read in full.

### Error Handling

Opening never throws because partial loading is unsupported — a file that does
not fit the windows, whose format is not recognised, or whose windows do not
establish the measurements and trailers is read in full. The failures are on
the handle: `save()` throws `SAVE_REFUSED` and `getFileBuffer()` `INVALID_ARGUMENT` for a
partially loaded file, and `saveToFile()` throws when the source is no longer
readable, has changed since it was opened, or the destination changed before
the write could commit. Once rendering starts, a failed save invalidates the
handle, every later save rejects until you reopen it, and failures before
rendering leave the handle unchanged.

```typescript
import { isTagLibError } from "taglib-wasm";

try {
  using file = await taglib.open(fileInput);
  file.tag().setTitle("New Title");
  file.save();
} catch (error) {
  if (
    isTagLibError(error, "SAVE_REFUSED") &&
    error.details.reason === "partial-load"
  ) {
    // Partial load: reopen in full to edit in memory
    using full = await taglib.open(fileInput, { partial: false });
    full.tag().setTitle("New Title");
    full.save();
    const updated = full.getFileBuffer();
  }
}
```

## Processing Optimization

### Minimize File Operations

```typescript
// ❌ Inefficient: Multiple operations
{
  using file1 = await taglib.open(buffer);
  file1.tag().setTitle("Title");
}
{
  using file2 = await taglib.open(buffer);
  file2.tag().setArtist("Artist");
}
{
  using file3 = await taglib.open(buffer);
  file3.tag().setAlbum("Album");
}

// ✅ Efficient: Single operation
{
  using file = await taglib.open(buffer);
  const tag = file.tag();
  tag.setTitle("Title");
  tag.setArtist("Artist");
  tag.setAlbum("Album");
}
```

### Lazy Loading

Only read what you need:

```typescript
// Simple API - automatically optimized
const tags = await readTags(buffer); // Only reads tags
const props = await readProperties(buffer); // Only reads properties

// Full API - manual optimization
class LazyAudioFile {
  private file: AudioFile;
  private _tags?: TagData;
  private _props?: AudioProperties;

  constructor(file: AudioFile) {
    this.file = file;
  }

  get tags(): TagData {
    if (!this._tags) {
      this._tags = this.file.tag();
    }
    return this._tags;
  }

  get properties(): AudioProperties {
    if (!this._props) {
      this._props = this.file.audioProperties();
    }
    return this._props;
  }

  [Symbol.dispose]() {
    this.file.dispose();
  }
}

// Usage
{
  using lazy = new LazyAudioFile(await taglib.open(buffer));
  console.log(lazy.tags.title);
}
```

### Selective Tag Updates

Only update changed fields:

```typescript
class SmartTagger {
  private original: TagData;
  private file: AudioFile;

  constructor(file: AudioFile) {
    this.file = file;
    this.original = file.tag();
  }

  updateTags(updates: Partial<TagData>) {
    let hasChanges = false;

    if (updates.title && updates.title !== this.original.title) {
      this.file.tag().setTitle(updates.title);
      hasChanges = true;
    }

    if (updates.artist && updates.artist !== this.original.artist) {
      this.file.tag().setArtist(updates.artist);
      hasChanges = true;
    }

    if (updates.album && updates.album !== this.original.album) {
      this.file.tag().setAlbum(updates.album);
      hasChanges = true;
    }

    // Only save if there were changes
    if (hasChanges) {
      return this.file.save();
    }

    return true;
  }
}
```

## Batch Operations

### Using Simple API Batch Functions (Recommended)

The Simple API provides optimized batch processing functions that automatically
handle concurrency and resource management, delivering **10-20x performance
improvements** over sequential processing:

```typescript
import {
  readMetadataBatch,
  readPropertiesBatch,
  readTagsBatch,
} from "taglib-wasm/simple";

// Read tags from multiple files efficiently (10-20x faster)
const result = await readTagsBatch(files, {
  concurrency: 8, // Optimal for most systems
  onProgress: (processed, total) => {
    console.log(`${processed}/${total} files processed`);
  },
});

// Read complete metadata (tags + properties + cover art + dynamics) in one batch
const metadata = await readMetadataBatch(files, { concurrency: 8 });

// Read just audio properties efficiently
const properties = await readPropertiesBatch(files, { concurrency: 8 });

// Real-world performance measurements:
// - Sequential: ~90 seconds for 19 files
// - readTagsBatch (concurrency=8): ~5 seconds (18x faster!)
// - readMetadataBatch (concurrency=8): ~6 seconds (15x faster!)
```

### Performance Comparison Table

| Operation      | Sequential | Batch (c=8) | Batch (c=16) | Speedup |
| -------------- | ---------- | ----------- | ------------ | ------- |
| 19 files tags  | ~90s       | **~5s**     | **~3s**      | 18-30x  |
| 100 files tags | ~475s      | **~25s**    | **~15s**     | 19-32x  |
| 20 track album | ~100s      | **~5s**     | **~3s**      | 20-33x  |
| Full metadata  | ~120s      | **~6s**     | **~4s**      | 20-30x  |

### Concurrency Tuning Guide

The optimal concurrency depends on your system and file location:

```typescript
// LOCAL SSD: Higher concurrency for fast disk I/O
const ssdResult = await readTagsBatch(localFiles, {
  concurrency: 12, // SSDs can handle 8-16 concurrent reads
});

// NETWORK/HDD: Lower concurrency for slower I/O
const networkResult = await readTagsBatch(networkFiles, {
  concurrency: 6, // Network/HDD benefits from 4-8 concurrency
});

// MEMORY CONSTRAINED: Reduce concurrency
const lowMemResult = await readTagsBatch(files, {
  concurrency: 4, // Each file uses ~2x its size in memory
});

// AUTO-TUNE: Find optimal concurrency
async function findOptimalConcurrency(files: string[]) {
  const testFile = files.slice(0, 10); // Test with first 10 files
  let bestTime = Infinity;
  let bestConcurrency = 4;

  for (const c of [4, 6, 8, 12, 16]) {
    const start = performance.now();
    await readTagsBatch(testFile, { concurrency: c });
    const time = performance.now() - start;

    if (time < bestTime) {
      bestTime = time;
      bestConcurrency = c;
    }
  }

  return bestConcurrency;
}
```

### Album Processing Pattern

For processing complete albums, use batch operations for maximum performance:

```typescript
import { readMetadataBatch } from "taglib-wasm/simple";
import { readdir } from "fs/promises";
import { basename, join } from "path";

async function processAlbum(albumPath: string) {
  // Get all audio files
  const files = await readdir(albumPath);
  const audioFiles = files
    .filter((f) => /\.(mp3|flac|m4a|ogg)$/i.test(f))
    .map((f) => join(albumPath, f))
    .sort(); // Ensure track order

  // Process all tracks in parallel (10-20x faster)
  const result = await readMetadataBatch(audioFiles, {
    concurrency: 8,
  });

  // Extract album-level statistics
  const albumData = {
    trackCount: result.items.length,
    totalDuration: 0,
    averageBitrate: 0,
    hasCompleteCoverArt: true,
    tracks: [] as Record<string, unknown>[],
  };

  for (const item of result.items) {
    if (item.status !== "ok") continue; // narrow the ok/error union
    const { path: filePath, data } = item;
    if (data.properties) {
      albumData.totalDuration += data.properties.duration || 0;
      albumData.averageBitrate += data.properties.bitrate || 0;
    }

    if (!data.hasCoverArt) {
      albumData.hasCompleteCoverArt = false;
    }

    albumData.tracks.push({
      file: basename(filePath),
      ...data.tags,
      duration: data.properties?.duration,
      bitrate: data.properties?.bitrate,
      hasCoverArt: data.hasCoverArt,
    });
  }

  albumData.averageBitrate = Math.round(
    albumData.averageBitrate / result.items.length,
  );

  return albumData;
}

// Process a 20-track album in ~5 seconds instead of ~100 seconds!
const album = await processAlbum("/music/Pink Floyd - The Wall");
```

### Sequential Processing

Best for memory-constrained environments or when using the Full API:

```typescript
async function processSequentially(files: string[]) {
  const taglib = await TagLib.initialize();
  const results = [];

  for (const filePath of files) {
    const buffer = await Deno.readFile(filePath);
    using file = await taglib.open(buffer);

    const result = {
      path: filePath,
      tags: file.tag(),
      properties: file.audioProperties(),
    };
    results.push(result);

    // Optional: Force garbage collection between files
    if (globalThis.gc) {
      globalThis.gc();
    }
  }

  return results;
}
```

### Parallel Processing

Best for CPU-bound operations with sufficient memory:

```typescript
async function processInParallel(files: string[], concurrency = 4) {
  const taglib = await TagLib.initialize();

  // Process in chunks
  const chunks = [];
  for (let i = 0; i < files.length; i += concurrency) {
    chunks.push(files.slice(i, i + concurrency));
  }

  const results = [];
  for (const chunk of chunks) {
    const chunkResults = await Promise.all(
      chunk.map(async (filePath) => {
        const buffer = await Deno.readFile(filePath);
        using file = await taglib.open(buffer);

        return {
          path: filePath,
          tags: file.tag(),
          properties: file.audioProperties(),
        };
      }),
    );

    results.push(...chunkResults);
  }

  return results;
}
```

### Stream Processing

For very large collections:

```typescript
async function* streamProcess(files: string[]) {
  const taglib = await TagLib.initialize();

  for (const filePath of files) {
    try {
      const buffer = await Deno.readFile(filePath);
      using file = await taglib.open(buffer);

      yield {
        path: filePath,
        tags: file.tag(),
        properties: file.audioProperties(),
      };
    } catch (error) {
      yield {
        path: filePath,
        error: error.message,
      };
    }
  }
}

// Usage
for await (const result of streamProcess(files)) {
  console.log(result);
  // Process immediately, don't accumulate in memory
}
```

## Runtime-Specific Optimizations

### Node.js Optimizations

```typescript
import { Worker } from "worker_threads";
import { createReadStream } from "fs";
import { pipeline } from "stream/promises";
import type { Readable } from "stream";

// Use streams for large files
async function processLargeFile(path: string) {
  const chunks: Buffer[] = [];
  const stream: Readable = createReadStream(path);

  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve, reject) => {
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });

  const buffer = Buffer.concat(chunks);
  return processBuffer(new Uint8Array(buffer));
}

// Use Worker threads
const worker = new Worker("./tag-worker.js");
worker.postMessage({ buffer });
```

### Deno Optimizations

```typescript
// Use Deno's native file operations
const buffer = await Deno.readFile(path); // Efficient native read

// Use Workers for CPU-intensive tasks
const worker = new Worker(new URL("./tag-worker.ts", import.meta.url).href, {
  type: "module",
});

worker.postMessage({ cmd: "process", buffer });

// tag-worker.ts
self.onmessage = async (e) => {
  const { cmd, buffer } = e.data;
  if (cmd === "process") {
    const taglib = await TagLib.initialize();
    using file = await taglib.open(buffer);
    const tags = file.tag();
    self.postMessage({ tags });
  }
};
```

### Browser Optimizations

```typescript
// Use Web Workers
const worker = new Worker("tag-worker.js");

// Process file uploads efficiently
async function handleFileUpload(file: File) {
  // Use streams for large files
  if (file.size > 50 * 1024 * 1024) {
    // > 50MB
    const reader = file.stream().getReader();
    const chunks: Uint8Array[] = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    const buffer = new Uint8Array(
      chunks.reduce((acc, chunk) => acc + chunk.length, 0),
    );

    let offset = 0;
    for (const chunk of chunks) {
      buffer.set(chunk, offset);
      offset += chunk.length;
    }

    return buffer;
  } else {
    // Small files can be read at once
    return new Uint8Array(await file.arrayBuffer());
  }
}

// Cache Wasm module
let cachedModule: TagLib | null = null;

async function getCachedTagLib(): Promise<TagLib> {
  if (!cachedModule) {
    cachedModule = await TagLib.initialize();
  }
  return cachedModule;
}
```

### Cloudflare Workers Optimizations

```typescript
// Optimize for Workers constraints
export default {
  async fetch(request: Request): Promise<Response> {
    // Initialize once per request
    const taglib = await TagLib.initialize();

    // Stream response for large files
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();

    // Process in background
    (async () => {
      try {
        const buffer = new Uint8Array(await request.arrayBuffer());
        using file = await taglib.open(buffer);

        const metadata = {
          tags: file.tag(),
          properties: file.audioProperties(),
        };

        await writer.write(new TextEncoder().encode(JSON.stringify(metadata)));
      } finally {
        await writer.close();
      }
    })();

    return new Response(readable, {
      headers: { "Content-Type": "application/json" },
    });
  },
};
```

## Benchmarking

### Performance Measurement

```typescript
class PerformanceMonitor {
  private metrics = new Map<string, number[]>();

  async measure<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const start = performance.now();

    try {
      return await operation();
    } finally {
      const duration = performance.now() - start;

      if (!this.metrics.has(name)) {
        this.metrics.set(name, []);
      }
      this.metrics.get(name)!.push(duration);
    }
  }

  getStats(name: string) {
    const times = this.metrics.get(name) || [];
    if (times.length === 0) return null;

    const sorted = [...times].sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);

    return {
      count: times.length,
      min: sorted[0],
      max: sorted[sorted.length - 1],
      avg: sum / times.length,
      median: sorted[Math.floor(times.length / 2)],
      p95: sorted[Math.floor(times.length * 0.95)],
      p99: sorted[Math.floor(times.length * 0.99)],
    };
  }

  report() {
    console.log("Performance Report:");
    for (const [name, _] of this.metrics) {
      const stats = this.getStats(name);
      console.log(`\n${name}:`);
      console.log(`  Count: ${stats.count}`);
      console.log(`  Min: ${stats.min.toFixed(2)}ms`);
      console.log(`  Avg: ${stats.avg.toFixed(2)}ms`);
      console.log(`  Median: ${stats.median.toFixed(2)}ms`);
      console.log(`  P95: ${stats.p95.toFixed(2)}ms`);
      console.log(`  P99: ${stats.p99.toFixed(2)}ms`);
      console.log(`  Max: ${stats.max.toFixed(2)}ms`);
    }
  }
}

// Usage
const monitor = new PerformanceMonitor();

// Benchmark initialization
await monitor.measure("init", () => TagLib.initialize());

// Benchmark file operations
const taglib = await TagLib.initialize();
for (const file of testFiles) {
  const buffer = await Deno.readFile(file);

  await monitor.measure("open", async () => {
    using f = await taglib.open(buffer);
    return Promise.resolve();
  });

  await monitor.measure("read_tags", async () => {
    using f = await taglib.open(buffer);
    const tags = f.tag();
    return Promise.resolve(tags);
  });

  await monitor.measure("write_tags", async () => {
    using f = await taglib.open(buffer);
    f.tag().setTitle("New Title");
    f.save();
    return Promise.resolve();
  });
}

monitor.report();
```

### Memory Profiling

```typescript
class MemoryProfiler {
  private baseline: number;
  private samples: Array<{ label: string; usage: number }> = [];

  constructor() {
    this.baseline = this.getCurrentMemory();
  }

  private getCurrentMemory(): number {
    if (typeof process !== "undefined" && process.memoryUsage) {
      return process.memoryUsage().heapUsed;
    } else if (performance.memory) {
      return performance.memory.usedJSHeapSize;
    }
    return 0;
  }

  sample(label: string) {
    const current = this.getCurrentMemory();
    const delta = current - this.baseline;

    this.samples.push({
      label,
      usage: delta,
    });

    return delta;
  }

  report() {
    console.log("Memory Profile:");
    console.log(`Baseline: ${(this.baseline / 1024 / 1024).toFixed(2)}MB`);

    for (const sample of this.samples) {
      const mb = sample.usage / 1024 / 1024;
      const sign = mb >= 0 ? "+" : "";
      console.log(`${sample.label}: ${sign}${mb.toFixed(2)}MB`);
    }

    const peak = Math.max(...this.samples.map((s) => s.usage));
    console.log(`\nPeak delta: +${(peak / 1024 / 1024).toFixed(2)}MB`);
  }
}

// Usage
const profiler = new MemoryProfiler();

const taglib = await TagLib.initialize();
profiler.sample("After init");

const buffer = await Deno.readFile("large-file.flac");
profiler.sample("After file read");

{
  using file = await taglib.open(buffer);
  profiler.sample("After file open");

  const tags = file.tag();
  profiler.sample("After tag read");
}
profiler.sample("After dispose");

profiler.report();
```

## Performance Tips

### 🎯 Performance Checklist

1. **Use Batch APIs** - 10-20x speedup for multiple files
2. **Set Optimal Concurrency** - Default 8, tune based on system
3. **Enable Worker Pool** - 4x speedup for complex operations
4. **Initialize Once** - Reuse TagLib instance
5. **Choose Right API** - Simple API for most use cases
6. **Profile First** - Measure before optimizing

### 📊 Performance Decision Tree

```
Processing multiple files?
├─ YES → Use batch APIs
│   ├─ Just tags? → readTagsBatch()
│   ├─ Full metadata? → readMetadataBatch()
│   └─ Whole directory? → scanFolder()
└─ NO → Use simple API
    ├─ Just reading? → readTags()
    └─ Need to modify? → applyTagsToFile()
```

### 🚀 Real-World Examples

#### Fast Album Processing

```typescript
// Process a 20-track album in ~5 seconds (vs ~100 seconds sequential)
import { readMetadataBatch } from "taglib-wasm/simple";

async function analyzeAlbum(albumPath: string) {
  const files = await getAudioFiles(albumPath);

  // Batch process with optimal concurrency
  const results = await readMetadataBatch(files, {
    concurrency: 8,
  });

  // Extract insights (narrow the ok/error union first)
  const okItems = results.items.filter((r) => r.status === "ok");
  const analysis = {
    totalTracks: results.items.length,
    totalDuration: okItems.reduce(
      (sum, r) => sum + (r.data.properties?.duration || 0),
      0,
    ),
    missingCoverArt: okItems.filter((r) => !r.data.hasCoverArt).length,
    needsNormalization: okItems.filter(
      (r) => !r.data.dynamics?.replayGainTrackGain,
    ).length,
  };

  return analysis;
}
```

#### Optimal Library Scanning

```typescript
// Scan 10,000 files in ~50 seconds (vs ~14 hours sequential)
import { scanFolder } from "taglib-wasm";

async function scanMusicLibrary(rootPath: string) {
  const result = await scanFolder(rootPath, {
    recursive: true,
    onProgress: (processed, total) => {
      if (processed % 100 === 0) {
        console.log(`Progress: ${processed}/${total}`);
      }
    },
  });

  console.log(
    `Scanned ${
      result.items.filter((i) => i.status === "ok").length
    } files in ${result.duration}ms`,
  );
  return result;
}
```

#### Memory-Efficient Streaming

```typescript
// Process large collections without memory issues
async function* streamLargeLibrary(files: string[], batchSize = 50) {
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize);

    // Process batch
    const results = await readTagsBatch(batch, {
      concurrency: 4, // Lower for memory efficiency
    });

    yield results;

    // Optional: Force GC between batches
    if (global.gc) global.gc();
  }
}

// Usage
let totalProcessed = 0;
for await (const batch of streamLargeLibrary(allFiles)) {
  totalProcessed += batch.items.length;
  console.log(`Processed: ${totalProcessed} files`);
}
```

### 📈 Performance Monitoring

```typescript
class PerformanceTracker {
  private metrics: Map<string, number[]> = new Map();

  async track<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      const duration = performance.now() - start;

      if (!this.metrics.has(name)) {
        this.metrics.set(name, []);
      }
      this.metrics.get(name)!.push(duration);

      // Log slow operations
      if (duration > 1000) {
        console.warn(`Slow operation: ${name} took ${duration.toFixed(0)}ms`);
      }
    }
  }

  getStats(name: string) {
    const times = this.metrics.get(name) || [];
    if (times.length === 0) return null;

    return {
      avg: times.reduce((a, b) => a + b) / times.length,
      min: Math.min(...times),
      max: Math.max(...times),
      count: times.length,
    };
  }
}

// Usage
const tracker = new PerformanceTracker();

const tags = await tracker.track("readTags", () => readTags("song.mp3"));

const batchResult = await tracker.track("batchProcess", () =>
  readTagsBatch(files, { concurrency: 8 }),
);

// View performance stats
console.log(tracker.getStats("batchProcess"));
```

### 🎓 Advanced Optimization Techniques

#### 1. Adaptive Concurrency

```typescript
async function adaptiveBatchProcess(files: string[]) {
  // Start with high concurrency
  let concurrency = 16;
  let errors = 0;

  while (files.length > 0 && concurrency >= 2) {
    const batch = files.splice(0, 100);
    const result = await readTagsBatch(batch, { concurrency });

    // Reduce concurrency if errors occur
    const errorCount = result.items.filter((i) => i.status === "error").length;
    if (errorCount > errors) {
      concurrency = Math.floor(concurrency / 2);
      console.log(`Reducing concurrency to ${concurrency}`);
    }

    errors = errorCount;
  }
}
```

#### 2. Predictive Caching

```typescript
class PredictiveCache {
  private cache = new Map<string, any>();

  async prefetchAlbum(firstTrack: string) {
    const dir = path.dirname(firstTrack);
    const files = await readdir(dir);
    const audioFiles = files.filter((f) => /\.(mp3|flac|m4a)$/i.test(f));

    // Prefetch entire album when first track is accessed
    if (audioFiles.length > 1) {
      const paths = audioFiles.map((f) => path.join(dir, f));
      const results = await readTagsBatch(paths, {
        concurrency: 8,
      });

      // Cache all results
      results.items.forEach(({ path, data }) => {
        this.cache.set(path, data);
      });
    }
  }
}
```

#### 3. Memory Pool Management

```typescript
class MemoryEfficientProcessor {
  private memoryLimit = 500 * 1024 * 1024; // 500MB
  private currentUsage = 0;

  async processWithMemoryLimit(files: string[]) {
    const batches = [];
    let currentBatch = [];
    let batchSize = 0;

    for (const file of files) {
      const size = await getFileSize(file);

      // Start new batch if memory limit exceeded
      if (batchSize + size * 2 > this.memoryLimit) {
        batches.push(currentBatch);
        currentBatch = [];
        batchSize = 0;
      }

      currentBatch.push(file);
      batchSize += size * 2; // Account for processing overhead
    }

    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    // Process batches sequentially to stay within memory limit
    const results = [];
    for (const batch of batches) {
      const batchResult = await readTagsBatch(batch, {
        concurrency: 4, // Lower concurrency for memory efficiency
      });
      results.push(...batchResult.items);

      // Force GC between batches
      if (global.gc) global.gc();
    }

    return results;
  }
}
```
