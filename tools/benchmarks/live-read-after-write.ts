/**
 * @fileoverview Read latency around a write/save on the live handle.
 *
 *   pnpm exec tsx tools/benchmarks/live-read-after-write.ts
 *
 * Sections:
 *  - latency: warm reads, save-then-read, and write-then-read pairs on both
 *    backends, for the MP3 and MP4 kiss-snippet fixtures (WASI also by path).
 *    The "write + read" pair is the 130 µs measurement the live-handle report
 *    quoted; the split shows which half it is.
 *  - attribution: the WASI read projection and the two write routes timed at
 *    their own boundaries (native call, MessagePack, JS remap), so the pair's
 *    cost is not restated as one opaque number.
 *  - memory: Wasm linear-memory growth per open buffer/path handle, and
 *    whether a dispose lets the next batch reuse that space.
 *
 * Medians after warmups; N >= 200 for every latency figure. The committed
 * build/taglib-wasi.wasm predates the tl_live_* exports, so rebuild it first
 * (`pnpm run build:wasm:wasi`); the benchmark exits with that instruction.
 *
 * Measured on this branch (macOS arm64, Node 26): warm properties() 3–5 µs,
 * and properties() immediately after save() 3–5 µs — save() refreshes the
 * read cache, so the next read does not project again. A write followed by a
 * read is the write plus one projection: ~36–55 µs read half (native
 * projection 17 µs + MessagePack decode 5 µs + JS remap 9 µs + surface), and
 * the MP3 comment write adds ~40 µs of full-map apply. Reads never parse the
 * file; a save renders the live object and reparses the rendered bytes once.
 * The ~130 µs figure in the live-handle report is a write+read pair, not a
 * read.
 */

import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AudioFile } from "../../src/taglib.ts";
import { TagLib } from "../../src/taglib.ts";
import { createTagLib } from "../../src/taglib/taglib-class.ts";
import { loadWasiHost } from "../../src/runtime/wasi-host-loader.ts";
import { loadTagLibModule } from "../../src/runtime/module-loader.ts";
import {
  openLiveBuffer,
  openLivePath,
  readLiveState,
  saveLiveFile,
  writeLiveScalar,
} from "../../src/runtime/wasi-adapter/live-io.ts";
import { decodeMessagePack } from "../../src/msgpack/decoder.ts";
import { remapKeysFromTagLib } from "../../src/constants/properties.ts";
import {
  AUDIO_KEYS,
  INTERNAL_KEYS,
  preserveEmptyValues,
} from "../../src/runtime/wasi-adapter/tag-keys.ts";

const ROOT = process.cwd();
const FIXTURES = {
  mp3: resolve(ROOT, "tests/test-files/mp3/kiss-snippet.mp3"),
  m4a: resolve(ROOT, "tests/test-files/mp4/kiss-snippet.m4a"),
} as const;
type Fixture = keyof typeof FIXTURES;

const WARM_N = 500;
const CHANGE_N = 300;
const LARGE_FIXTURE = resolve(ROOT, "tests/test-files/mp3/large-1_2MiB.mp3");

interface Stats {
  median: number;
  p10: number;
  p90: number;
  min: number;
}

function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  const q = (p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  return { median: q(0.5), p10: q(0.1), p90: q(0.9), min: sorted[0]! };
}

function fmt(value: number): string {
  return value >= 100 ? value.toFixed(0) : value.toFixed(2);
}

function row(label: string, s: Stats): string {
  return (
    `  ${label.padEnd(30)} median ${fmt(s.median).padStart(7)} µs` +
    `  p10 ${fmt(s.p10).padStart(6)}  p90 ${fmt(s.p90).padStart(7)}` +
    `  min ${fmt(s.min).padStart(6)}`
  );
}

function toMicros(ns: bigint): number {
  return Number(ns) / 1_000;
}

function measure(fn: () => void): number {
  const start = process.hrtime.bigint();
  fn();
  return toMicros(process.hrtime.bigint() - start);
}

async function openSource(
  taglib: TagLib,
  fixture: Fixture,
  source: "buffer" | "path",
  pathCopy: string,
): Promise<AudioFile> {
  if (source === "path") return taglib.open(pathCopy);
  return taglib.open(readFileSync(FIXTURES[fixture]));
}

async function benchOne(
  taglib: TagLib,
  backend: string,
  fixture: Fixture,
  source: "buffer" | "path",
  pathCopy: string,
): Promise<void> {
  const file = await openSource(taglib, fixture, source, pathCopy);
  try {
    for (let i = 0; i < 200; i++) file.properties();
    for (let i = 0; i < 100; i++) file.tag().title;

    const warmProps: number[] = [];
    const warmTag: number[] = [];
    for (let i = 0; i < WARM_N; i++) {
      warmProps.push(measure(() => file.properties()));
      warmTag.push(measure(() => file.tag().title));
    }

    const saveTimes: number[] = [];
    const postSaveProps: number[] = [];
    const postSaveTag: number[] = [];
    const postSaveGet: number[] = [];
    for (let i = 0; i < CHANGE_N; i++) {
      file.setProperty("TITLE", `title-${i}`);
      saveTimes.push(measure(() => file.save()));
      postSaveProps.push(measure(() => file.properties()));
      postSaveTag.push(measure(() => file.tag().title));
      postSaveGet.push(measure(() => file.getProperty("TITLE")));
    }

    // The quoted 130 µs number: one property write and one properties() read,
    // timed separately so the pair is not mistaken for the read alone.
    const commentWrite: number[] = [];
    const commentRead: number[] = [];
    for (let i = 0; i < CHANGE_N; i++) {
      commentWrite.push(
        measure(() => file.setProperty("comment", `comment-${i}`)),
      );
      commentRead.push(measure(() => file.properties()));
    }

    const typedPair: number[] = [];
    const typedWrite: number[] = [];
    const typedRead: number[] = [];
    for (let i = 0; i < CHANGE_N; i++) {
      const start = process.hrtime.bigint();
      file.tag().setTitle(`typed-${i}`);
      const wrote = process.hrtime.bigint();
      const title = file.tag().title;
      const read = process.hrtime.bigint();
      void title;
      typedWrite.push(toMicros(wrote - start));
      typedRead.push(toMicros(read - wrote));
      typedPair.push(toMicros(read - start));
    }
    file.save();

    console.log(`\n=== [${backend}] ${fixture} ${source} ===`);
    console.log(`  file size: ${readFileSync(FIXTURES[fixture]).length} bytes`);
    console.log(row("properties() warm", stats(warmProps)));
    console.log(row("tag().title warm", stats(warmTag)));
    console.log(row("save()", stats(saveTimes)));
    console.log(row("properties() after save", stats(postSaveProps)));
    console.log(row("tag().title after save", stats(postSaveTag)));
    console.log(row("getProperty() after save", stats(postSaveGet)));
    console.log(row("setProperty(comment)", stats(commentWrite)));
    console.log(row("properties() after comment", stats(commentRead)));
    console.log(
      row(
        "write+read pair (comment)",
        stats(commentWrite.map((v, i) => v + commentRead[i]!)),
      ),
    );
    console.log(row("tag().setTitle", stats(typedWrite)));
    console.log(row("tag().title after title", stats(typedRead)));
    console.log(row("write+read pair (title)", stats(typedPair)));
  } finally {
    file.dispose();
  }
}

/** The projection half of handle-state's refresh(), reproduced for timing. */
function project(raw: Record<string, unknown>): {
  tagData: Record<string, unknown>;
  properties: Record<string, string[]>;
} {
  const tagData = preserveEmptyValues(remapKeysFromTagLib(raw));
  const properties: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (AUDIO_KEYS.has(key) || INTERNAL_KEYS.has(key)) continue;
    if (key.startsWith("----:")) continue;
    if (key === "year" || key === "track") continue;
    if (value === undefined || value === null) continue;
    const texts = Array.isArray(value) ? value : [value];
    const strings = texts.filter(
      (entry): entry is string | number | boolean =>
        typeof entry === "string" ||
        typeof entry === "number" ||
        typeof entry === "boolean",
    );
    if (strings.length > 0) properties[key] = strings.map(String);
  }
  return { tagData, properties };
}

async function benchInternals(fixture: Fixture): Promise<void> {
  const wasi = await loadWasiHost({
    wasmPath: resolve(ROOT, "build/taglib-wasi.wasm"),
    preopens: {},
  });
  try {
    const bytes = readFileSync(FIXTURES[fixture]);
    const handle = openLiveBuffer(wasi, bytes);
    try {
      for (let i = 0; i < 200; i++) readLiveState(wasi, handle);

      const nativeRead: number[] = [];
      const jsDecode: number[] = [];
      const jsProject: number[] = [];
      for (let i = 0; i < WARM_N; i++) {
        const start = process.hrtime.bigint();
        const state = readLiveState(wasi, handle);
        const decodedAt = process.hrtime.bigint();
        const raw = decodeMessagePack<Record<string, unknown>>(state);
        const projectedAt = process.hrtime.bigint();
        project(raw);
        const doneAt = process.hrtime.bigint();
        nativeRead.push(toMicros(decodedAt - start));
        jsDecode.push(toMicros(projectedAt - decodedAt));
        jsProject.push(toMicros(doneAt - projectedAt));
      }

      const commentWrite: number[] = [];
      const titleWrite: number[] = [];
      for (let i = 0; i < CHANGE_N; i++) {
        commentWrite.push(
          measure(() => writeLiveScalar(wasi, handle, "comment", `c${i}`)),
        );
        titleWrite.push(
          measure(() => writeLiveScalar(wasi, handle, "title", `t${i}`)),
        );
      }

      console.log(`\n=== WASI live internals — ${fixture} ===`);
      console.log(row("tl_live_get_state (native)", stats(nativeRead)));
      console.log(row("msgpack decode (JS)", stats(jsDecode)));
      console.log(row("remap+property build (JS)", stats(jsProject)));
      console.log(row("tl_live_set_scalar comment", stats(commentWrite)));
      console.log(row("tl_live_set_scalar title", stats(titleWrite)));
    } finally {
      wasi.tl_live_dispose(handle);
    }
  } finally {
    wasi[Symbol.dispose]();
  }
}

async function benchMemory(): Promise<void> {
  const large = readFileSync(LARGE_FIXTURE);
  const tempDir = mkdtempSync(join(tmpdir(), "taglib-live-mem-"));
  const hostPath = join(tempDir, "large.mp3");
  writeFileSync(hostPath, large);
  try {
    const wasi = await loadWasiHost({
      wasmPath: resolve(ROOT, "build/taglib-wasi.wasm"),
      preopens: { "/work": tempDir },
    });
    try {
      const wasiPath = "/work/large.mp3";
      const handleCount = (): number => wasi.tl_live_handle_count();
      const resident = (): number => wasi.memory.buffer.byteLength;
      const HANDLES = 96;

      const warm = openLivePath(wasi, wasiPath);
      wasi.tl_live_dispose(warm);
      const bufferBase = resident();
      const bufferHandles: number[] = [];
      for (let i = 0; i < HANDLES; i++) {
        bufferHandles.push(openLiveBuffer(wasi, large));
      }
      const bufferAfter = resident();
      for (const handle of bufferHandles) wasi.tl_live_dispose(handle);
      const countAfterDispose = handleCount();
      const bufferReopenBase = resident();
      const reopened: number[] = [];
      for (let i = 0; i < HANDLES; i++)
        reopened.push(openLiveBuffer(wasi, large));
      const bufferReopenAfter = resident();
      for (const handle of reopened) wasi.tl_live_dispose(handle);

      const pathBase = resident();
      const pathHandles: number[] = [];
      for (let i = 0; i < 256; i++)
        pathHandles.push(openLivePath(wasi, wasiPath));
      const pathAfter = resident();
      for (const handle of pathHandles) wasi.tl_live_dispose(handle);
      const pathCountAfterDispose = handleCount();

      console.log("\n=== Wasm resident memory (WASI, 1.18 MB fixture) ===");
      console.log(
        `  buffer handle: ${Math.round((bufferAfter - bufferBase) / HANDLES)} B/handle` +
          ` (${HANDLES} handles, ${bufferAfter - bufferBase} B growth)`,
      );
      console.log(
        `  handles after dispose: ${countAfterDispose}` +
          `; reopen ${HANDLES}: ${bufferReopenAfter - bufferReopenBase} B growth`,
      );
      console.log(
        `  path handle: ${Math.round((pathAfter - pathBase) / 256)} B/handle` +
          ` (256 handles, ${pathAfter - pathBase} B growth)`,
      );
      console.log(`  path handles after dispose: ${pathCountAfterDispose}`);

      // A save replaces the parsed file object with a fresh parse; this checks
      // that the old one is not retained across cycles.
      const saveHandle = openLiveBuffer(wasi, large);
      const saveBase = resident();
      for (let i = 0; i < 50; i++) {
        writeLiveScalar(wasi, saveHandle, "title", `cycle-${i}`);
        saveLiveFile(wasi, saveHandle, undefined, false);
      }
      const saveAfter = resident();
      console.log(
        `  50 save cycles on one buffer handle: ${saveAfter - saveBase} B growth` +
          `; handles while open: ${handleCount()}`,
      );
      wasi.tl_live_dispose(saveHandle);
    } finally {
      wasi[Symbol.dispose]();
    }

    const module = await loadTagLibModule({ forceWasmType: "emscripten" });
    const emscripten = createTagLib(module);
    const heapBytes = (): number | undefined =>
      module.wasmMemory?.buffer.byteLength ?? module.HEAPU8?.byteLength;
    console.log("\n=== Wasm resident memory (Emscripten, 85 KB MP3) ===");
    const base = heapBytes();
    if (base === undefined) {
      console.log(
        "  the shipped Emscripten wrapper does not expose HEAPU8/wasmMemory; skipped",
      );
    } else {
      const current = (): number => heapBytes() ?? base;
      const HANDLES = 96;
      const files: AudioFile[] = [];
      for (let i = 0; i < HANDLES; i++) {
        files.push(await emscripten.open(readFileSync(FIXTURES.mp3)));
      }
      const after = current();
      for (const file of files) file.dispose();
      const reopenBase = current();
      const again: AudioFile[] = [];
      for (let i = 0; i < HANDLES; i++) {
        again.push(await emscripten.open(readFileSync(FIXTURES.mp3)));
      }
      const reopenAfter = current();
      for (const file of again) file.dispose();
      console.log(
        `  buffer handle: ${Math.round((after - base) / HANDLES)} B/handle` +
          ` (${HANDLES} handles, ${after - base} B growth)`,
      );
      console.log(`  reopen ${HANDLES}: ${reopenAfter - reopenBase} B growth`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const probe = new WebAssembly.Module(
    readFileSync(resolve(ROOT, "build/taglib-wasi.wasm")),
  );
  if (
    !WebAssembly.Module.exports(probe).some(
      (e) => e.name === "tl_live_open_buffer",
    )
  ) {
    throw new Error(
      "build/taglib-wasi.wasm has no tl_live_* exports: run `pnpm run build:wasm:wasi` first",
    );
  }

  const tempDir = mkdtempSync(join(tmpdir(), "taglib-live-bench-"));
  try {
    for (const backend of ["wasi", "emscripten"] as const) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      for (const fixture of Object.keys(FIXTURES) as Fixture[]) {
        const sources: Array<"buffer" | "path"> =
          backend === "wasi" ? ["buffer", "path"] : ["buffer"];
        for (const source of sources) {
          const pathCopy = join(tempDir, `${backend}-${fixture}.${fixture}`);
          copyFileSync(FIXTURES[fixture], pathCopy);
          await benchOne(taglib, backend, fixture, source, pathCopy);
        }
      }
    }
    for (const fixture of Object.keys(FIXTURES) as Fixture[]) {
      await benchInternals(fixture);
    }
    await benchMemory();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
