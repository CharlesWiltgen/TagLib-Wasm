/**
 * Destination binding:
 *  - public in-place writers capture the destination generation (or absence)
 *    at invocation, before their first await, and carry it through open and
 *    publication (applyTagsToFile, batch writers, TagLib.edit)
 *  - batch entries for one file, however spelled, apply in input order
 *  - queued saves to one file from one handle apply in call order (each
 *    adopts its predecessor's commit); another writer's change rejects
 */
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
      await expectRejects(() => pending, "FILE_CHANGED");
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

describe("batch entries for one file apply in input order", () => {
  // Owner decision (2026-12-15): entries for the same file, however spelled,
  // apply in input order and all report ok.
  it("duplicate spellings of one target apply in input order", async () => {
    const original = new Uint8Array(await readFile(MP3));
    await withTempDir(async (dir) => {
      const target = join(dir, "song.mp3");
      const dotted = `${dir}${sep}.${sep}song.mp3`;
      await writeFile(target, original);
      let progress = 0;
      const result = await writeTagsBatch(
        [
          { path: target, tags: { artist: "First" } },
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
        "ok",
      ]);
      expect(progress).toStrictEqual(2);
      const tl = await TagLib.initialize({ forceWasmType: "wasi" });
      const reopened = await tl.open(new Uint8Array(await readFile(target)), {
        partial: false,
      });
      try {
        expect(reopened.tag().artist).toStrictEqual("First");
        expect(reopened.tag().title).toStrictEqual("Last");
      } finally {
        reopened.dispose();
      }
    });
  });
});

describe("queued saves adopt their predecessor's commit", () => {
  for (const backend of BACKENDS) {
    // Owner decision (2026-12-15): a queued save adopts the state its
    // predecessor on this handle committed; only another writer's change rejects.
    it(`[${backend}] associates queued saves to hard-linked destination names`, async () => {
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
          await Promise.all([one, two]);
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(new Uint8Array(await readFile(first)), {
          partial: false,
        });
        try {
          expect(reopened.tag().title).toStrictEqual("Second");
        } finally {
          reopened.dispose();
        }
      });
    });

    it(`[${backend}] three queued saves to one file all apply`, async () => {
      await withTempDir(async (dir) => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const target = join(dir, "copy.mp3");
        const file = await tl.open(new Uint8Array(await readFile(MP3)));
        file.setProperties({ title: ["Three"] });
        await Promise.all([1, 2, 3].map(() => file.saveToFile(target)));
        file.dispose();
        const saved = await tl.open(target);
        expect(saved.getProperty("title")).toStrictEqual(["Three"]);
        saved.dispose();
      });
    });

    it(`[${backend}] a queued save rejects another program's change, a later call accepts it`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const original = new Uint8Array(await readFile(MP3));
      const intruder = new Uint8Array(await readFile(FLAC));
      await withTempDir(async (dir) => {
        const target = join(dir, "a.mp3");
        const file = await tl.open(Uint8Array.from(original), {
          partial: false,
        });
        try {
          file.tag().setTitle("First");
          await file.saveToFile(target);
          const first = new Uint8Array(await readFile(target));
          writeFileSync(target, intruder);
          await file.saveToFile(target);
          expect(new Uint8Array(await readFile(target))).toStrictEqual(first);

          const one = file.saveToFile(target);
          file.tag().setTitle("Second");
          const two = file.saveToFile(target);
          writeFileSync(target, intruder);
          await one;
          await expectRejects(() => two, FileOperationError);
          expect(new Uint8Array(await readFile(target))).toStrictEqual(
            intruder,
          );
        } finally {
          file.dispose();
        }
      });
    });

    it(`[${backend}] rejects a queued save when the destination gains a hard link before commit`, async () => {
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
          const save = file.saveToFile(target);
          await started;
          await link(target, alias);
          release();
          await expectRejects(
            () => save,
            FileOperationError,
            "more hard links",
          );
        } finally {
          file.dispose();
        }
        expect(new Uint8Array(await readFile(target))).toStrictEqual(original);
      });
    });
  }
});
