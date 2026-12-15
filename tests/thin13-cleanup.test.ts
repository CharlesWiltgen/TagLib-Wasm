/**
 * Thin-13:
 *  - a verified consecutive MPEG stream after leading padding is structural
 *    audio evidence (not discarded by incomplete tracker geometry)
 *  - Musepack probe evidence requires a real stream header before structural
 *    strength; degenerate probes stay speculative
 *  - existing destinations bind and revalidate their canonical target and
 *    parent identity
 *  - queued saves associate by the verified canonical destination, not path
 *    spelling, and only adopt a predecessor that committed a successor of the
 *    generation/absence captured at invocation
 */
import {
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { FileOperationError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import {
  captureDestinationExpectation,
  commitBytesSync,
} from "../src/utils/publish.ts";
import { expectRejects } from "./_assert-helpers.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";
const FLAC = "tests/test-files/flac/kiss-snippet.flac";
const MOD_FIXTURE = "tests/test-files/mod/mod-id3-title.mod";
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
type Mode = "buffer" | "path";
const MODES: readonly Mode[] = ["buffer", "path"];
const WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;
const encoder = new TextEncoder();

function mpegFrameChain(frameCount: number): Uint8Array {
  const frameLength = 417;
  const bytes = new Uint8Array(frameCount * frameLength);
  for (let i = 0; i < frameCount; i++) {
    const at = i * frameLength;
    bytes[at] = 0xff;
    bytes[at + 1] = 0xfb;
    bytes[at + 2] = 0x90;
    bytes[at + 3] = 0x00;
  }
  return bytes;
}

async function openMode(
  tl: TagLib,
  mode: Mode,
  path: string,
  bytes: Uint8Array,
): Promise<AudioFile> {
  return mode === "path" ? tl.open(path, { partial: false }) : tl.open(bytes);
}

async function readSaved(
  file: AudioFile,
  mode: Mode,
  path: string,
): Promise<Uint8Array> {
  return mode === "path"
    ? new Uint8Array(await readFile(path))
    : file.getFileBuffer();
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "taglib-thin13-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function bytesAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

async function partialWithSuspendedSave(
  tl: TagLib,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<{
  file: AudioFile;
  started: Promise<void>;
  release: () => void;
}> {
  const source = new File([bytes], "src.mp3");
  const originalArrayBuffer = source.arrayBuffer.bind(source);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let reads = 0;
  source.arrayBuffer = async () => {
    const data = await originalArrayBuffer();
    if (reads++ === 0) {
      started.resolve();
      await gate.promise;
    }
    return data;
  };
  const file = await tl.open(source, WINDOWS);
  return { file, started: started.promise, release: () => gate.resolve() };
}

describe("thin13 selector evidence", () => {
  for (const backend of BACKENDS) {
    for (const mode of MODES) {
      it(`[${backend}] ${mode}: padded consecutive MPEG stream is structural despite truncated 8CHN metadata`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const frames = mpegFrameChain(5);
        const bytes = new Uint8Array(frames.length + 1);
        bytes[0] = 0;
        bytes.set(frames, 1);
        bytes[950] = 1;
        bytes[952] = 0;
        bytes.set(encoder.encode("8CHN"), 1080);
        await withTempDir(async (dir) => {
          const path = join(dir, "padded.mp3");
          if (mode === "path") await writeFile(path, bytes);
          const file = await openMode(tl, mode, path, bytes);
          let saved: Uint8Array;
          try {
            expect(file.getFormat()).toStrictEqual("MP3");
            file.tag().setTitle("Padded MPEG");
            expect(file.save()).toStrictEqual(true);
            saved = await readSaved(file, mode, path);
          } finally {
            file.dispose();
          }
          expect(bytesAt(saved, 0, 3)).toStrictEqual("ID3");
          const reopened = await openMode(tl, mode, path, saved);
          try {
            expect(reopened.getFormat()).toStrictEqual("MP3");
            expect(reopened.tag().title).toStrictEqual("Padded MPEG");
          } finally {
            reopened.dispose();
          }
        });
      });

      it(`[${backend}] ${mode}: incidental embedded MPEG frames do not outrank valid MOD geometry`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const mod = new Uint8Array(await readFile(MOD_FIXTURE));
        mod.set(mpegFrameChain(3), 1084);
        await withTempDir(async (dir) => {
          const path = join(dir, "incidental.mod");
          if (mode === "path") await writeFile(path, mod);
          const file = await openMode(tl, mode, path, mod);
          try {
            expect(file.getFormat()).toStrictEqual("MOD");
          } finally {
            file.dispose();
          }
        });
      });

      for (const title of ["MPCKSE Live", "MP+7 Live"] as const) {
        it(`[${backend}] ${mode}: truncated 8CHN MOD titled ${JSON.stringify(title)} stays MOD through a fresh reopen`, async () => {
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const original = new Uint8Array(await readFile(MOD_FIXTURE));
          const truncated = original.slice(0, 2108);
          truncated.fill(0, 0, 20);
          truncated.set(encoder.encode(title), 0);
          await withTempDir(async (dir) => {
            const path = join(dir, "truncated.mod");
            if (mode === "path") await writeFile(path, truncated);
            const file = await openMode(tl, mode, path, truncated);
            let saved: Uint8Array;
            try {
              expect(file.getFormat()).toStrictEqual("MOD");
              file.tag().setTitle("Edited MOD");
              expect(file.save()).toStrictEqual(true);
              saved = await readSaved(file, mode, path);
            } finally {
              file.dispose();
            }
            expect(bytesAt(saved, 1080, 4)).toStrictEqual("8CHN");
            const reopened = await openMode(tl, mode, path, saved);
            try {
              expect(reopened.getFormat()).toStrictEqual("MOD");
              expect(reopened.tag().title).toStrictEqual("Edited MOD");
            } finally {
              reopened.dispose();
            }
          });
        });

        it(`[${backend}] ${mode}: complete 8CHN MOD titled ${JSON.stringify(title)} is not refused against the weak probe`, async () => {
          const tl = await TagLib.initialize({ forceWasmType: backend });
          const original = new Uint8Array(await readFile(MOD_FIXTURE));
          original.fill(0, 0, 20);
          original.set(encoder.encode(title), 0);
          await withTempDir(async (dir) => {
            const path = join(dir, "complete.mod");
            if (mode === "path") await writeFile(path, original);
            const file = await openMode(tl, mode, path, original);
            try {
              expect(file.getFormat()).toStrictEqual("MOD");
            } finally {
              file.dispose();
            }
          });
        });
      }
    }
  }
});

describe("thin13 existing destination binding", () => {
  it.skipIf(process.platform === "win32")(
    "captures and revalidates the canonical target for an existing destination",
    async () => {
      await withTempDir(async (dir) => {
        const oldDir = join(dir, "old");
        const newDir = join(dir, "new");
        mkdirSync(oldDir);
        mkdirSync(newDir);
        const original = new Uint8Array(await readFile(MP3));
        const oldTarget = join(oldDir, "song.mp3");
        const newTarget = join(newDir, "song.mp3");
        const alias = join(dir, "alias.mp3");
        await writeFile(oldTarget, original);
        symlinkSync(oldTarget, alias);
        try {
          const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
          const { file, started, release } = await partialWithSuspendedSave(
            tl,
            Uint8Array.from(original),
          );
          try {
            file.tag().setTitle("Canonical Target");
            const save = file.saveToFile(alias);
            await started;
            renameSync(oldTarget, newTarget);
            unlinkSync(alias);
            symlinkSync(newTarget, alias);
            release();
            await expectRejects(
              () => save,
              FileOperationError,
              "changed before the save could be committed",
            );
          } finally {
            file.dispose();
          }
          expect(new Uint8Array(await readFile(newTarget))).toStrictEqual(
            original,
          );
        } finally {
          try {
            unlinkSync(alias);
          } catch {
            // The link was already removed by the test cleanup path.
          }
        }
      });
    },
  );

  it("captures and revalidates the parent directory identity for an existing destination", async () => {
    await withTempDir(async (dir) => {
      const parent = join(dir, "parent");
      const oldParent = join(dir, "parent-old");
      mkdirSync(parent);
      const target = join(parent, "out.mp3");
      const original = new Uint8Array(await readFile(MP3));
      await writeFile(target, original);
      const expectation = captureDestinationExpectation(target);
      renameSync(parent, oldParent);
      mkdirSync(parent);
      renameSync(join(oldParent, "out.mp3"), target);
      expect(() =>
        commitBytesSync(target, new Uint8Array([1, 2, 3, 4]), expectation),
      ).toThrowError(FileOperationError);
      expect(new Uint8Array(readFileSync(target))).toStrictEqual(original);
    });
  });
});

describe("thin13 queued destination binding", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] associates queued saves by canonical destination across spelling`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      await withTempDir(async (dir) => {
        const canonical = join(dir, "same.mp3");
        const dotted = `${dir}${sep}.${sep}same.mp3`;
        const { file, started, release } = await partialWithSuspendedSave(
          tl,
          Uint8Array.from(await readFile(MP3)),
        );
        try {
          file.tag().setTitle("First");
          const first = file.saveToFile(canonical);
          await started;
          file.tag().setTitle("Second");
          const second = file.saveToFile(dotted);
          release();
          await Promise.all([first, second]);
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(
          Uint8Array.from(await readFile(canonical)),
          { partial: false },
        );
        try {
          expect(reopened.tag().title).toStrictEqual("Second");
        } finally {
          reopened.dispose();
        }
      });
    });
  }

  it.skipIf(process.platform === "win32")(
    "does not adopt a predecessor that committed to a different canonical target",
    async () => {
      const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
      await withTempDir(async (dir) => {
        const targetA = join(dir, "a.mp3");
        const targetB = join(dir, "b.mp3");
        const alias = join(dir, "alias.mp3");
        const originalA = new Uint8Array(await readFile(MP3));
        const originalB = new Uint8Array(await readFile(FLAC));
        await writeFile(targetA, originalA);
        await writeFile(targetB, originalB);
        symlinkSync(targetA, alias);
        try {
          const { file, started, release } = await partialWithSuspendedSave(
            tl,
            Uint8Array.from(originalA),
          );
          try {
            file.tag().setTitle("First");
            const first = file.saveToFile(alias);
            await started;
            unlinkSync(alias);
            symlinkSync(targetB, alias);
            file.tag().setTitle("Second");
            const second = file.saveToFile(alias);
            unlinkSync(alias);
            symlinkSync(targetA, alias);
            release();
            await first;
            await expectRejects(
              () => second,
              FileOperationError,
              "changed before the save could be committed",
            );
          } finally {
            file.dispose();
          }
          expect(new Uint8Array(await readFile(targetB))).toStrictEqual(
            originalB,
          );
          const reopened = await tl.open(
            Uint8Array.from(await readFile(targetA)),
            { partial: false },
          );
          try {
            expect(reopened.tag().title).toStrictEqual("First");
          } finally {
            reopened.dispose();
          }
        } finally {
          try {
            unlinkSync(alias);
          } catch {
            // The link was already removed.
          }
        }
      });
    },
  );
});
