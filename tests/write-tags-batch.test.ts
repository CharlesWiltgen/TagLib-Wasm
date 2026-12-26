/**
 * @fileoverview Batch writes: writeTagsBatch + editTagsBatch (taglib-pmhp).
 *
 * The Simple API's read side has batch surfaces (readTagsBatch,
 * readMetadataBatch); the write side had none — consumers hand-rolled
 * open -> mutate -> saveToFile loops with per-file try/catch, status
 * counts, and abort checks. writeTagsBatch ships the same BatchOptions
 * contract (concurrency/continueOnError/onProgress/signal) for writes,
 * with per-file status, atomicity (a failed file stays pre-write), and
 * abort between files. updateFolderTags is removed in favor of this
 * surface (single batch-write convention).
 */

import { beforeAll, describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import { writeFileSync } from "node:fs";
import {
  link,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectRejects } from "./_assert-helpers.ts";
import { TagLib } from "../src/taglib.ts";
import {
  editTagsBatch,
  readTags,
  writeTagsBatch,
} from "../src/simple/index.ts";
import type { PropertyMap, TagInput } from "../src/types.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { useSimpleBackend } from "./simple-backend.ts";

interface TempFiles {
  mp3: string;
  flac: string;
  corrupt: string;
}

async function makeTempFiles(): Promise<TempFiles> {
  const dir = await mkdtemp(join(tmpdir(), "taglib-"));
  const mp3 = `${dir}/song1.mp3`;
  const flac = `${dir}/song2.flac`;
  const corrupt = `${dir}/broken.mp3`;
  await writeFile(mp3, new Uint8Array(await readFile(FIXTURE_PATH.mp3)));
  await writeFile(flac, new Uint8Array(await readFile(FIXTURE_PATH.flac)));
  await writeFile(corrupt, new Uint8Array(4096)); // not audio
  return { mp3, flac, corrupt };
}

/** The properties stored in the file at `path`. */
async function withFile(path: string): Promise<PropertyMap> {
  const tl = await TagLib.initialize();
  const file = await tl.open(path);
  try {
    return file.properties();
  } finally {
    file.dispose();
  }
}

async function bytesOf(path: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(path));
}

function runScenarios(): void {
  it("writeTagsBatch applies tags to every file; ok items preserve input order", async () => {
    const { mp3, flac } = await makeTempFiles();
    const result = await writeTagsBatch([
      { path: mp3, tags: { title: "New Title" } },
      { path: flac, tags: { artist: "New Artist" } },
    ]);
    expect(result.items.length).toStrictEqual(2);
    expect(result.items.every((i) => i.status === "ok")).toStrictEqual(true);
    expect(result.items[0].path).toStrictEqual(mp3);
    expect(result.items[1].path).toStrictEqual(flac);
    const mp3Tags = await readTags(mp3);
    const flacTags = await readTags(flac);
    expect(mp3Tags.title).toStrictEqual(["New Title"]);
    expect(flacTags.artist).toStrictEqual(["New Artist"]);
  });

  it("writeTagsBatch takes tags read from the file as applyTagsToFile does", async () => {
    const { mp3 } = await makeTempFiles();
    await writeTagsBatch([
      {
        path: mp3,
        properties: {
          TRACKNUMBER: ["03/09"],
          DISCNUMBER: ["01/02"],
          BPM: ["127.53"],
          DATE: ["1999-02-03"],
        },
      },
    ]);
    const tags = await readTags(mp3);
    const after = async (edit: Partial<TagInput>) => {
      const result = await writeTagsBatch([{ path: mp3, tags: edit }]);
      expect(result.items[0].status).toStrictEqual("ok");
      const { trackNumber, discNumber, bpm, date } = await withFile(mp3);
      return [trackNumber, discNumber, bpm, date];
    };
    const same = [["03/09"], ["01/02"], ["127.53"], ["1999-02-03"]];
    expect([
      await after({ ...tags, album: ["New"] }),
      await after({ ...tags, track: 4 }),
    ]).toStrictEqual([same, [["4/09"], ...same.slice(1)]]);
  });

  it("onProgress reports processed/total with the current file", async () => {
    const { mp3, flac } = await makeTempFiles();
    const calls: Array<[number, number, string]> = [];
    await writeTagsBatch(
      [
        { path: mp3, tags: { title: "A" } },
        { path: flac, tags: { title: "B" } },
      ],
      {
        concurrency: 1,
        onProgress: (processed, total, file) =>
          calls.push([processed, total, file]),
      },
    );
    expect(calls).toStrictEqual([
      [1, 2, mp3],
      [2, 2, flac],
    ]);
  });

  it("failed file is left in its pre-write state; others still succeed", async () => {
    const { mp3, corrupt } = await makeTempFiles();
    const before = await bytesOf(corrupt);
    const result = await writeTagsBatch([
      { path: corrupt, tags: { title: "X" } },
      { path: mp3, tags: { title: "OK" } },
    ]);
    expect(result.items[0].status).toStrictEqual("error");
    expect(result.items[1].status).toStrictEqual("ok");
    // Atomicity: the failed file's bytes are untouched.
    expect(await bytesOf(corrupt)).toStrictEqual(before);
    const tags = await readTags(mp3);
    expect(tags.title).toStrictEqual(["OK"]);
  });

  it("continueOnError=false rejects on the first failure", async () => {
    const { mp3, corrupt } = await makeTempFiles();
    await expect(() =>
      writeTagsBatch(
        [
          { path: corrupt, tags: { title: "X" } },
          { path: mp3, tags: { title: "OK" } },
        ],
        { continueOnError: false },
      ),
    ).rejects.toThrow();
  });

  it("AbortSignal stops between files, never mid-save", async () => {
    const { mp3, flac } = await makeTempFiles();
    const flacBefore = await bytesOf(flac);
    const controller = new AbortController();
    await expectRejects(
      () =>
        writeTagsBatch(
          [
            { path: mp3, tags: { title: "First" } },
            { path: flac, tags: { title: "Second" } },
          ],
          {
            concurrency: 1,
            signal: controller.signal,
            onProgress: (processed) => {
              if (processed === 1) controller.abort();
            },
          },
        ),
      DOMException,
      "aborted",
    );
    // First file was written, second never opened: bytes unchanged.
    const tags = await readTags(mp3);
    expect(tags.title).toStrictEqual(["First"]);
    expect(await bytesOf(flac)).toStrictEqual(flacBefore);
  });

  it("editTagsBatch mutator variant applies per-file edits and saves", async () => {
    const { mp3, flac } = await makeTempFiles();
    const result = await editTagsBatch([mp3, flac], (audioFile) =>
      audioFile.tag().setTitle("Mutated"),
    );
    expect(result.items.length).toStrictEqual(2);
    expect(result.items.every((i) => i.status === "ok")).toStrictEqual(true);
    const mp3Tags = await readTags(mp3);
    const flacTags = await readTags(flac);
    expect(mp3Tags.title).toStrictEqual(["Mutated"]);
    expect(flacTags.title).toStrictEqual(["Mutated"]);
  });

  it("editTagsBatch saves once an async mutator has finished", async () => {
    const { mp3, flac } = await makeTempFiles();
    const mine = new RangeError("late");
    const { items } = await editTagsBatch([mp3, flac], async (file, path) => {
      file.tag().setTitle("First");
      await Promise.resolve();
      if (path === flac) throw mine;
      file.tag().setArtist("Second");
    });
    expect(items.map(({ status }) => status)).toStrictEqual(["ok", "error"]);
    expect(items[1]).toStrictEqual({
      status: "error",
      path: flac,
      error: mine,
    });
    const saved = await readTags(mp3);
    expect([saved.title, saved.artist]).toStrictEqual([["First"], ["Second"]]);
    expect((await readTags(flac)).title).not.toStrictEqual(["First"]);
  });

  it("editTagsBatch gives back what the mutator threw", async () => {
    const { mp3 } = await makeTempFiles();
    const mine = new RangeError("mine");
    const mutator = (): never => {
      throw mine;
    };
    const { items } = await editTagsBatch([mp3], mutator);
    expect(items).toStrictEqual([{ status: "error", path: mp3, error: mine }]);
    await expect(
      editTagsBatch([mp3], mutator, { continueOnError: false }),
    ).rejects.toBe(mine);
  });

  it("empty input returns an empty result", async () => {
    const result = await writeTagsBatch([]);
    expect(result.items).toStrictEqual([]);
  });

  // --- Post-review contracts (tuneup write-model review) ---

  it("editTagsBatch delivers the correct path per invocation under concurrency", async () => {
    const { mp3, flac } = await makeTempFiles();
    const third = `${mp3.replace("song1", "song3")}`.replace(".mp3", ".flac");
    await writeFile(third, new Uint8Array(await readFile(FIXTURE_PATH.flac)));
    const seen = new Map<string, string>();
    await editTagsBatch(
      [mp3, flac, third],
      (audioFile, path) => {
        seen.set(path, "called");
        // Title is derived from the path, so an order-coupled (wrong) path
        // assignment would produce a mismatched title.
        audioFile.tag().setTitle(`title-of-${path.split("/").pop()}`);
      },
      { concurrency: 3 },
    );
    expect(seen.size).toStrictEqual(3);
    for (const path of [mp3, flac, third]) {
      const tags = await readTags(path);
      expect(tags.title).toStrictEqual([`title-of-${path.split("/").pop()}`]);
    }
  });

  it("writeTagsBatch properties: raw wire-key sets (modeled + multi-value)", async () => {
    const { mp3 } = await makeTempFiles();
    const result = await writeTagsBatch([
      {
        path: mp3,
        properties: { BARCODE: ["LC1234"], PERFORMER: ["A", "B"] },
      },
    ]);
    expect(result.items[0].status).toStrictEqual("ok");
    const tags = await readTags(mp3, {
      includeProperties: ["BARCODE", "PERFORMER"],
    });
    expect(tags.extraProperties).toStrictEqual({
      BARCODE: ["LC1234"],
      PERFORMER: ["A", "B"],
    });
  });

  it("writeTagsBatch properties: removal via empty array, no carrier", async () => {
    const { mp3 } = await makeTempFiles();
    // Seed a COMPILATION frame.
    const tl = await TagLib.initialize();
    const seed = await tl.open(mp3);
    seed.setProperty("COMPILATION", "1");
    await seed.saveToFile(mp3);
    seed.dispose();

    const result = await writeTagsBatch([
      { path: mp3, properties: { COMPILATION: [] } },
    ]);
    expect(result.items[0].status).toStrictEqual("ok");

    const reopened = await tl.open(mp3);
    const props = reopened.properties() as Record<string, string[]>;
    reopened.dispose();
    expect(props.compilation).toStrictEqual(undefined); // no key, no [""] carrier
    const tags = await readTags(mp3);
    expect(tags.compilation).toStrictEqual(undefined);
  });

  it("writeTagsBatch PUBLISHER+LABEL pair in a single save", async () => {
    const { mp3 } = await makeTempFiles();
    // Seed a stale legacy PUBLISHER frame.
    const tl = await TagLib.initialize();
    const seed = await tl.open(mp3);
    seed.setProperty("PUBLISHER", "Legacy");
    await seed.saveToFile(mp3);
    seed.dispose();

    const result = await writeTagsBatch([
      {
        path: mp3,
        properties: { LABEL: ["Apple"], PUBLISHER: [] },
      },
    ]);
    expect(result.items[0].status).toStrictEqual("ok");

    const reopened = await tl.open(mp3);
    const props = reopened.properties() as Record<string, string[]>;
    reopened.dispose();
    expect(props.label).toStrictEqual(["Apple"]);
    expect(props.publisher).toStrictEqual(undefined); // removed, no carrier
  });

  it("writeTagsBatch combines tags + properties in one update", async () => {
    const { mp3 } = await makeTempFiles();
    const tl = await TagLib.initialize();
    const seed = await tl.open(mp3);
    seed.setProperty("COMPILATION", "1");
    await seed.saveToFile(mp3);
    seed.dispose();

    const result = await writeTagsBatch([
      {
        path: mp3,
        tags: { title: "Combined" },
        properties: { BARCODE: ["X1"], COMPILATION: [] },
      },
    ]);
    expect(result.items[0].status).toStrictEqual("ok");

    const reopened = await tl.open(mp3);
    const props = reopened.properties() as Record<string, string[]>;
    reopened.dispose();
    expect(props.title).toStrictEqual(["Combined"]);
    expect(props.barcode).toStrictEqual(["X1"]);
    expect(props.compilation).toStrictEqual(undefined);
  });

  // Owner decision (2026-12-15): entries for the same file apply in input
  // order and all report ok.
  // The default concurrency is 4: same-file entries must still serialize.
  for (const concurrency of [1, 4]) {
    it(`duplicate paths apply in input order and all report ok (concurrency ${concurrency})`, async () => {
      const { mp3, flac } = await makeTempFiles();
      const progress: Array<[number, number, string]> = [];
      const result = await writeTagsBatch(
        [
          { path: mp3, tags: { title: "First", artist: "Kept" } },
          { path: flac, tags: { title: "Other" } },
          { path: mp3, tags: { title: "Last" } },
        ],
        {
          concurrency,
          onProgress: (processed, total, file) =>
            progress.push([processed, total, file]),
        },
      );
      expect(result.items.map((item) => item.status)).toStrictEqual([
        "ok",
        "ok",
        "ok",
      ]);
      expect(result.items.map((item) => item.path)).toStrictEqual([
        mp3,
        flac,
        mp3,
      ]);
      expect((await readTags(mp3)).title).toStrictEqual(["Last"]);
      expect((await readTags(mp3)).artist).toStrictEqual(["Kept"]);
      expect((await readTags(flac)).title).toStrictEqual(["Other"]);
      expect(progress.map(([, total]) => total)).toStrictEqual([3, 3, 3]);
      expect(
        progress.map(([processed]) => processed).sort((a, b) => a - b),
      ).toStrictEqual([1, 2, 3]);
      expect(progress.filter(([, , file]) => file === mp3)).toHaveLength(2);
      expect(progress.filter(([, , file]) => file === flac)).toHaveLength(1);
    });
  }

  it("a change by another program between two entries for one file is kept", async () => {
    const { mp3, flac } = await makeTempFiles();
    const intruder = await bytesOf(flac);
    const { items } = await writeTagsBatch(
      [
        { path: mp3, tags: { title: "First" } },
        { path: mp3, tags: { title: "Second" } },
      ],
      {
        concurrency: 1,
        onProgress: (processed) => {
          if (processed === 1) writeFileSync(mp3, intruder);
        },
      },
    );
    expect([items.map((item) => item.status), await bytesOf(mp3)]).toEqual([
      ["ok", "error"],
      intruder,
    ]);
  });

  it("a failed entry changes nothing, and the next one for the file applies", async () => {
    const { mp3 } = await makeTempFiles();
    let call = 0;
    const { items } = await editTagsBatch([mp3, mp3, mp3], (file) => {
      call++;
      file.setProperty(`ENTRY${call}`, "x");
      if (call === 2) throw new Error("the second fails");
    });
    const { ENTRY1, ENTRY2, ENTRY3 } = await withFile(mp3);
    expect([
      items.map((item) => item.status),
      ENTRY1,
      ENTRY2,
      ENTRY3,
    ]).toStrictEqual([["ok", "error", "ok"], ["x"], undefined, ["x"]]);
  });

  it("entries behind a failed one for the file do not run with continueOnError=false", async () => {
    const { mp3 } = await makeTempFiles();
    let calls = 0;
    await expectRejects(
      () =>
        editTagsBatch(
          [mp3, mp3, mp3],
          () => {
            calls++;
            throw new Error("the first fails");
          },
          { continueOnError: false },
        ),
      Error,
      "the first fails",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toStrictEqual(1);
  });

  it("a batch leaves what its entries leave one by one", async () => {
    const entry = fc.record({
      name: fc.constantFrom(
        "song1.mp3",
        "./song1.mp3",
        "link.mp3",
        "song2.flac",
      ),
      key: fc.constantFrom("title", "artist", "album"),
      value: fc.stringMatching(/^[a-z]{1,8}$/),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(entry, { minLength: 2, maxLength: 8 }),
        fc.integer({ min: 1, max: 6 }),
        fc.boolean(),
        async (entries, concurrency, linked) => {
          const { mp3, flac } = await makeTempFiles();
          const dir = dirname(mp3);
          // Windows allows a symlink only to an administrator.
          const alias = linked || process.platform === "win32" ? link : symlink;
          await alias(mp3, join(dir, "link.mp3"));
          const expected = new Map([
            [mp3, { ...(await readTags(mp3)) }],
            [flac, { ...(await readTags(flac)) }],
          ]);
          for (const { name, key, value } of entries) {
            const tags = expected.get(name === "song2.flac" ? flac : mp3);
            Object.assign(tags ?? {}, { [key]: [value] });
          }
          const { items } = await writeTagsBatch(
            entries.map(({ name, key, value }) => ({
              path: `${dir}/${name}`,
              tags: { [key]: value },
            })),
            { concurrency },
          );
          expect([
            items.filter((item) => item.status !== "ok"),
            await readTags(mp3),
            await readTags(flac),
          ]).toStrictEqual([[], expected.get(mp3), expected.get(flac)]);
          await rm(dir, { recursive: true, force: true });
        },
      ),
      { numRuns: 60 }, // each run opens and saves up to eight files
    );
  });

  it("duplicate paths do not reject with continueOnError=false", async () => {
    const { mp3 } = await makeTempFiles();
    const result = await writeTagsBatch(
      [
        { path: mp3, tags: { title: "First" } },
        { path: mp3, tags: { title: "Second" } },
      ],
      { concurrency: 1, continueOnError: false },
    );
    expect(result.items.map((item) => item.status)).toStrictEqual(["ok", "ok"]);
    expect((await readTags(mp3)).title).toStrictEqual(["Second"]);
  });

  it("writeTagsBatch properties take precedence over tags for the same key", async () => {
    const { mp3 } = await makeTempFiles();
    const result = await writeTagsBatch([
      {
        path: mp3,
        tags: { compilation: true },
        properties: { COMPILATION: [] },
      },
    ]);
    expect(result.items[0].status).toStrictEqual("ok");
    // The raw removal wins over the typed set (fold order): the flag is
    // gone entirely, not stored as a "1" or "0" carrier.
    const tl = await TagLib.initialize();
    const file = await tl.open(mp3);
    const props = file.properties() as Record<string, string[]>;
    file.dispose();
    expect(props.compilation).toStrictEqual(undefined);
    const tags = await readTags(mp3);
    expect(tags.compilation).toStrictEqual(undefined);
  });
}

describe("writeTagsBatch (taglib-pmhp) [wasi]", () => {
  beforeAll(() => useSimpleBackend(false));
  runScenarios();
});

describe("writeTagsBatch (taglib-pmhp) [emscripten]", () => {
  beforeAll(() => useSimpleBackend(true));
  runScenarios();
});
