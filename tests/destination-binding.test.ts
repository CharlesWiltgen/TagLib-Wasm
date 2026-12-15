/**
 * Destination binding:
 *  - public in-place writers capture the destination generation (or absence)
 *    at invocation, before their first await, and carry it through open and
 *    publication (applyTagsToFile, batch writers, TagLib.edit)
 *  - batch entries and queued saves bind their own destination independently;
 *    a later entry or queued save whose captured destination changes rejects
 */
import {
  link,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { FileOperationError } from "../src/errors.ts";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { applyTagsToFile, writeTagsBatch } from "../src/simple.ts";
import { expectRejects } from "./_assert-helpers.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";
const FLAC = "tests/test-files/flac/kiss-snippet.flac";
const BACKENDS = ["wasi", "emscripten"] as const;
const WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "taglib-dest-binding-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

describe("public in-place writers bind the destination before their first await", () => {
  it("applyTagsToFile rejects when the destination is replaced before opening", async () => {
    const original = new Uint8Array(await readFile(MP3));
    const replacement = new Uint8Array(await readFile(FLAC));
    await withTempDir(async (dir) => {
      const target = join(dir, "song.mp3");
      const other = join(dir, "other.bin");
      await writeFile(target, original);
      await writeFile(other, replacement);
      const pending = applyTagsToFile(target, { title: "Edited" });
      // Synchronously replace the destination after invocation captured its
      // generation but before the operation's first await resumes.
      unlinkSync(target);
      renameSync(other, target);
      await expectRejects(() => pending, FileOperationError);
      expect(new Uint8Array(await readFile(target))).toStrictEqual(replacement);
    });
  });

  for (const backend of BACKENDS) {
    it(`[${backend}] TagLib.edit rejects a destination replaced during the callback`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MP3));
      const replacement = new Uint8Array(await readFile(FLAC));
      await withTempDir(async (dir) => {
        const target = join(dir, "song.mp3");
        await writeFile(target, original);
        await expectRejects(
          () =>
            tl.edit(target, () => {
              unlinkSync(target);
              writeFileSync(target, replacement);
            }),
          FileOperationError,
        );
        expect(new Uint8Array(await readFile(target))).toStrictEqual(
          replacement,
        );
      });
    });
  }
});

describe("batch entries bind destinations independently", () => {
  it("duplicate spellings of one target do not coalesce; the later entry rejects the changed destination", async () => {
    const original = new Uint8Array(await readFile(MP3));
    await withTempDir(async (dir) => {
      const target = join(dir, "song.mp3");
      const dotted = `${dir}${sep}.${sep}song.mp3`;
      await writeFile(target, original);
      let progress = 0;
      const result = await writeTagsBatch(
        [
          { path: target, tags: { artist: "Ignored" } },
          { path: dotted, tags: { title: "Last" } },
        ],
        {
          concurrency: 1,
          onProgress: () => {
            progress++;
          },
        },
      );
      expect(result.items.map((item) => item.status)).toStrictEqual([
        "ok",
        "error",
      ]);
      expect(progress).toStrictEqual(2);
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const reopened = await tl.open(new Uint8Array(await readFile(target)), {
        partial: false,
      });
      try {
        expect(reopened.tag().artist).toStrictEqual("Ignored");
        expect(reopened.tag().title).toStrictEqual("Kiss");
      } finally {
        reopened.dispose();
      }
    });
  });
});

describe("queued saves bind independently", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects a queued save to a hard-linked name changed by its predecessor`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MP3));
      await withTempDir(async (dir) => {
        const first = join(dir, "a.mp3");
        const second = join(dir, "b.mp3");
        await writeFile(first, original);
        await link(first, second);
        const { file, started, release } = await partialWithSuspendedSave(
          tl,
          Uint8Array.from(original),
        );
        try {
          file.tag().setTitle("First");
          const one = file.saveToFile(first);
          await started;
          file.tag().setTitle("Second");
          const two = file.saveToFile(second);
          release();
          await one;
          await expectRejects(
            () => two,
            FileOperationError,
            "changed before the save could be committed",
          );
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(new Uint8Array(await readFile(first)), {
          partial: false,
        });
        try {
          expect(reopened.tag().title).toStrictEqual("First");
        } finally {
          reopened.dispose();
        }
      });
    });

    it(`[${backend}] preserves the link count captured by a queued save`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MP3));
      await withTempDir(async (dir) => {
        const target = join(dir, "a.mp3");
        const alias = join(dir, "b.mp3");
        await writeFile(target, original);
        const { file, started, release } = await partialWithSuspendedSave(
          tl,
          Uint8Array.from(original),
        );
        try {
          file.tag().setTitle("First");
          const one = file.saveToFile(target);
          await started;
          // The queued call captures a two-link expectation ...
          await link(target, alias);
          file.tag().setTitle("Second");
          const two = file.saveToFile(target);
          // ... that the file no longer matches at commit time.
          await unlink(alias);
          release();
          await one;
          await expectRejects(() => two, FileOperationError);
        } finally {
          file.dispose();
        }
      });
    });
  }
});
