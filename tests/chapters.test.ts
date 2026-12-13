/**
 * @fileoverview Chapter read/write tests across both Wasm backends.
 *
 * Fixtures (see tests/test-files/_gen/make-chapter-fixtures.sh):
 * - mp3/chapters-id3.mp3   — 2 ID3v2 CHAP frames ("Intro" 0–2 s, "Chapter 1" 2–4 s)
 * - mp4/chapters-qt.m4a    — QuickTime chapter track only (Nero chpl disabled)
 * - mp4/chapters-both.m4a  — QuickTime track + Nero chpl atom (same 2 chapters)
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { expectThrows } from "./_assert-helpers.ts";
import fc from "fast-check";
import { TagLib } from "../src/taglib.ts";
import { UnsupportedFormatError } from "../src/errors.ts";
import type { Chapter, SetChaptersOptions } from "../src/index.ts";

// Compile-time: the public Chapter/SetChaptersOptions shapes.
const _chapter: Chapter = { startTimeMs: 0 };
const _opts: SetChaptersOptions = { mp4ChapterStyle: "both" };
void _chapter;
void _opts;

const FILES = {
  id3: join("tests", "test-files", "mp3", "chapters-id3.mp3"),
  qt: join("tests", "test-files", "mp4", "chapters-qt.m4a"),
  both: join("tests", "test-files", "mp4", "chapters-both.m4a"),
  plainMp3: join("tests", "test-files", "mp3", "kiss-snippet.mp3"),
  plainM4a: join("tests", "test-files", "mp4", "kiss-snippet.m4a"),
  flac: join("tests", "test-files", "flac", "kiss-snippet.flac"),
} as const;

const BACKENDS = ["wasi", "emscripten"] as const;

async function open(backend: (typeof BACKENDS)[number], path: string) {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  return taglib.open(new Uint8Array(await readFile(path)));
}

/** Round-trip: setChapters → save → reopen the resulting buffer → getChapters. */
async function writeReadBack(
  backend: (typeof BACKENDS)[number],
  path: string,
  chapters: Chapter[],
  options?: SetChaptersOptions,
): Promise<Chapter[]> {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  const file = await taglib.open(new Uint8Array(await readFile(path)));
  let out: Uint8Array;
  try {
    file.setChapters(chapters, options);
    file.save();
    out = file.getFileBuffer();
  } finally {
    file.dispose();
  }
  const reopened = await taglib.open(out);
  try {
    return reopened.getChapters();
  } finally {
    reopened.dispose();
  }
}

interface Mp4Box {
  /** First byte of the payload (after the size/type header). */
  readonly payloadStart: number;
  /** First byte past the box. */
  readonly end: number;
}

/** Find a box `type` among the boxes in `[from, to)`, or undefined. */
function findBox(
  bytes: Uint8Array,
  from: number,
  to: number,
  type: string,
): Mp4Box | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = from;
  while (pos + 8 <= to) {
    let size = view.getUint32(pos);
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = to - pos;
    }
    if (size < header || pos + size > to) return undefined;
    const name = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7],
    );
    if (name === type) return { payloadStart: pos + header, end: pos + size };
    pos += size;
  }
  return undefined;
}

/**
 * The Nero `chpl` chapter list from the saved bytes, or undefined when the
 * atom is absent. `getChapters()` prefers the QuickTime track, so a missing
 * Nero list is invisible through the public read and must be checked here.
 */
function neroChpl(
  bytes: Uint8Array,
): { count: number; titles: string[] } | undefined {
  const moov = findBox(bytes, 0, bytes.length, "moov");
  const udta =
    moov === undefined
      ? undefined
      : findBox(bytes, moov.payloadStart, moov.end, "udta");
  const chpl =
    udta === undefined
      ? undefined
      : findBox(bytes, udta.payloadStart, udta.end, "chpl");
  if (chpl === undefined) return undefined;
  const version = bytes[chpl.payloadStart];
  const decoder = new TextDecoder();
  let pos = chpl.payloadStart + 4 + (version >= 1 ? 4 : 0);
  const count = bytes[pos++];
  const titles: string[] = [];
  for (let i = 0; i < count && pos + 9 <= chpl.end; i++) {
    pos += 8; // start time, 100-ns units
    const length = bytes[pos++];
    if (pos + length > chpl.end) break;
    titles.push(decoder.decode(bytes.subarray(pos, pos + length)));
    pos += length;
  }
  return { count, titles };
}

for (const backend of BACKENDS) {
  it(`[${backend}] reads ID3v2 CHAP frames with explicit end times`, async () => {
    const file = await open(backend, FILES.id3);
    try {
      const ch = file.getChapters();
      expect(ch.length).toStrictEqual(2);
      expect(ch.map((c) => c.source)).toStrictEqual(["id3", "id3"]);
      expect(ch.map((c) => c.title)).toStrictEqual(["Intro", "Chapter 1"]);
      expect(ch[0].endTimeMs).toStrictEqual(2000);
      expect(ch[1].endTimeMs).toStrictEqual(4000);
      expect(typeof ch[0].id).toStrictEqual("string");
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] reads MP4 QuickTime chapters; id undefined, end inferred`, async () => {
    const file = await open(backend, FILES.qt);
    try {
      const ch = file.getChapters();
      expect(ch.length).toStrictEqual(2);
      expect(ch.map((c) => c.source)).toStrictEqual(["quicktime", "quicktime"]);
      expect(ch[0].id).toStrictEqual(undefined);
      expect(ch[0].endTimeMs).toStrictEqual(ch[1].startTimeMs); // interior: next start
      expect(ch[1].endTimeMs).toStrictEqual(file.audioProperties()?.durationMs); // last: track end
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] MP4 with both QuickTime and Nero chapters — QuickTime wins`, async () => {
    const file = await open(backend, FILES.both);
    try {
      expect(
        file.getChapters().every((c) => c.source === "quicktime"),
      ).toStrictEqual(true);
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] files without chapters return []`, async () => {
    const file = await open(backend, FILES.plainMp3);
    try {
      expect(file.getChapters()).toStrictEqual([]);
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] MP3 round-trip; omitted endTimeMs is filled`, async () => {
    const file = await open(backend, FILES.plainMp3);
    const trackEndMs = file.audioProperties()?.durationMs ?? 0;
    file.dispose();
    const ch = await writeReadBack(backend, FILES.plainMp3, [
      { startTimeMs: 0, title: "A", id: "intro" },
      { startTimeMs: 1000, title: "B" },
    ]);
    expect(ch.map((c) => [c.startTimeMs, c.title, c.source])).toStrictEqual([
      [0, "A", "id3"],
      [1000, "B", "id3"],
    ]);
    expect(ch[0].id).toStrictEqual("intro");
    expect(ch[0].endTimeMs).toStrictEqual(1000); // filled from next chapter's start
    expect(ch[1].endTimeMs).toStrictEqual(trackEndMs); // filled from track length
  });

  it(`[${backend}] MP4 setChapters default style is quicktime`, async () => {
    const ch = await writeReadBack(backend, FILES.plainM4a, [
      { startTimeMs: 0, title: "X" },
      { startTimeMs: 1000, title: "Y" },
    ]);
    expect(ch.map((c) => [c.startTimeMs, c.title, c.source])).toStrictEqual([
      [0, "X", "quicktime"],
      [1000, "Y", "quicktime"],
    ]);
  });

  it(`[${backend}] MP4 setChapters nero style; QuickTime track removed`, async () => {
    const ch = await writeReadBack(
      backend,
      FILES.plainM4a,
      [
        { startTimeMs: 0, title: "N0" },
        { startTimeMs: 2000, title: "N1" },
      ],
      { mp4ChapterStyle: "nero" },
    );
    expect(ch.map((c) => [c.startTimeMs, c.title])).toStrictEqual([
      [0, "N0"],
      [2000, "N1"],
    ]);
    expect(ch.every((c) => c.source === "nero")).toStrictEqual(true);
  });

  it(`[${backend}] MP4 "both" with >255 chapters saves both lists`, async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({
      startTimeMs: i * 10,
      title: `c${i}`,
    }));
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(
      new Uint8Array(await readFile(FILES.plainM4a)),
    );
    let out: Uint8Array;
    try {
      file.setChapters(many, { mp4ChapterStyle: "both" });
      expect(file.save()).toStrictEqual(true);
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    // The Nero list is capped at 255 by the format. It exists only if the
    // "both" write really set it, and the QuickTime-first read cannot see
    // its absence.
    expect(neroChpl(out)).toStrictEqual({
      count: 255,
      titles: many.slice(0, 255).map((chapter) => chapter.title),
    });
    const reopened = await taglib.open(out);
    try {
      const ch = reopened.getChapters(); // prefers the QuickTime track
      expect(ch.length).toStrictEqual(300);
      expect(ch.every((c) => c.source === "quicktime")).toStrictEqual(true);
    } finally {
      reopened.dispose();
    }
  });

  it(`[${backend}] setChapters([]) clears all chapters`, async () => {
    expect(await writeReadBack(backend, FILES.both, [])).toStrictEqual([]);
  });

  it(`[${backend}] setChapters on an unsupported format throws`, async () => {
    const file = await open(backend, FILES.flac);
    try {
      expectThrows(
        () => file.setChapters([{ startTimeMs: 0, title: "x" }]),
        UnsupportedFormatError,
      );
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] property: MP3 chapter list round-trips`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const sourceBuffer = new Uint8Array(await readFile(FILES.plainMp3));
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            startTimeMs: fc.integer({ min: 0, max: 3_600_000 }),
            title: fc
              .string({ maxLength: 32 })
              .filter((s) => !s.includes("\0")),
          }),
          { minLength: 0, maxLength: 10 },
        ),
        async (raw) => {
          // De-dup by start time and sort so the expected list is well-defined.
          const expected = [
            ...new Map(raw.map((r) => [r.startTimeMs, r])).values(),
          ].sort((a, b) => a.startTimeMs - b.startTimeMs);
          const file = await taglib.open(sourceBuffer);
          let out: Uint8Array;
          try {
            file.setChapters(expected.map((e) => ({ ...e })));
            file.save();
            out = file.getFileBuffer();
          } finally {
            file.dispose();
          }
          const reopened = await taglib.open(out);
          try {
            const back = reopened.getChapters().map((c) => ({
              startTimeMs: c.startTimeMs,
              title: c.title ?? "",
            }));
            return (
              JSON.stringify(back) ===
              JSON.stringify(
                expected.map((e) => ({
                  startTimeMs: e.startTimeMs,
                  title: e.title,
                })),
              )
            );
          } finally {
            reopened.dispose();
          }
        },
      ),
      { numRuns: 60 }, // round-trip integrity; re-opens the Wasm file each run
    );
  });
}

// The WASI path-mode save-as rebuilds the file through a fresh handle
// (`saveViaFreshHandle`). Only WASI has that reconstruct for a full source.
it('[wasi] MP4 "both" survives a save-as reconstruct', async () => {
  const many = Array.from({ length: 300 }, (_, i) => ({
    startTimeMs: i * 10,
    title: `c${i}`,
  }));
  const dir = await mkdtemp(join(tmpdir(), "taglib-chapters-"));
  const source = join(dir, "source.m4a");
  const target = join(dir, "target.m4a");
  try {
    await writeFile(source, new Uint8Array(await readFile(FILES.plainM4a)));
    const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
    const file = await taglib.open(source); // WASI path mode
    try {
      file.setChapters(many, { mp4ChapterStyle: "both" });
      await file.saveToFile(target); // full-file reconstruct
    } finally {
      file.dispose();
    }
    const out = new Uint8Array(await readFile(target));
    // The reconstruct must carry the requested style: inferring it from the
    // QuickTime-first read ("both" reads back as "quicktime") clears Nero.
    expect(neroChpl(out)).toStrictEqual({
      count: 255,
      titles: many.slice(0, 255).map((chapter) => chapter.title),
    });
    const reopened = await taglib.open(out);
    try {
      const ch = reopened.getChapters();
      expect(ch.length).toStrictEqual(300);
      expect(ch.every((c) => c.source === "quicktime")).toStrictEqual(true);
    } finally {
      reopened.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
