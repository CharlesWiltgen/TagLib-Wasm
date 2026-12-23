/**
 * Thin-9: in-place file utilities bind one destination generation. A symlink
 * retargeted to another recording while they run must fail, and change neither.
 */
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { applyCoverArt } from "../src/simple/index.ts";
import {
  copyCoverArt,
  importCoverArt,
  importPictureWithType,
} from "../src/file-utils/index.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";
import { expectRejects } from "./_assert-helpers.ts";
import { useSimpleBackend } from "./simple-backend.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";
const FLAC = "tests/test-files/flac/kiss-snippet.flac";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function mutateFlacTitle(source: Uint8Array): Uint8Array {
  const out = source.slice();
  const needle = new TextEncoder().encode("Kiss");
  const at = out.findIndex((_, i) =>
    needle.every((byte, j) => out[i + j] === byte),
  );
  if (at < 0) throw new Error("FLAC title Kiss not found");
  out.set(new TextEncoder().encode("Mist"), at);
  return out;
}

async function createAliasPair(): Promise<{
  dir: string;
  targetA: string;
  targetB: string;
  alias: string;
  originalA: Uint8Array;
  originalB: Uint8Array;
}> {
  const dir = await mkdtemp(join(tmpdir(), "taglib-thin9-util-"));
  const targetA = join(dir, "a.flac");
  const targetB = join(dir, "b.flac");
  const alias = join(dir, "alias.flac");
  const originalA = new Uint8Array(await readFile(FLAC));
  const originalB = mutateFlacTitle(originalA);
  expect(originalB.length).toStrictEqual(originalA.length);
  await writeFile(targetA, originalA);
  await writeFile(targetB, originalB);
  await symlink(targetA, alias);
  return { dir, targetA, targetB, alias, originalA, originalB };
}

/** The file that a call names is noted before its first await, so no other is written. */
async function refusesRetargeted(
  prepare: (alias: string, dir: string) => Promise<() => Promise<unknown>>,
): Promise<void> {
  const { dir, targetA, targetB, alias, originalA, originalB } =
    await createAliasPair();
  try {
    const edit = await prepare(alias, dir);
    const running = edit();
    rmSync(alias);
    symlinkSync(targetB, alias);
    await expectRejects(() => running, "FILE_CHANGED");
    expect(new Uint8Array(await readFile(targetA))).toStrictEqual(originalA);
    expect(new Uint8Array(await readFile(targetB))).toStrictEqual(originalB);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

for (const backend of [
  { id: "wasi", bufferMode: false },
  { id: "emscripten", bufferMode: true },
] as const) {
  describe(`[${backend.id}] in-place utility destination identity`, () => {
    beforeAll(async () => {
      await useSimpleBackend(backend.bufferMode);
    });

    for (const name of ["importCoverArt", "importPictureWithType"] as const) {
      it(`${name} refuses a destination that is retargeted after the call`, () =>
        refusesRetargeted(async (alias, dir) => {
          const image = join(dir, "cover.png");
          await writeFile(image, PNG);
          return name === "importCoverArt"
            ? () => importCoverArt(alias, image)
            : () => importPictureWithType(alias, image, "BackCover");
        }));
    }

    for (const copyAll of [false, true]) {
      it(`copyCoverArt (all: ${copyAll}) refuses a destination that is retargeted after the call`, () =>
        refusesRetargeted(async (alias, dir) => {
          const source = join(dir, "source.mp3");
          const mp3 = new Uint8Array(await readFile(MP3));
          await writeFile(source, await applyCoverArt(mp3, PNG, "image/png"));
          return () => copyCoverArt(source, alias, { copyAll });
        }));
    }

    it("refuses an in-place utility when the destination identity cannot be established", async () => {
      const { dir, alias } = await createAliasPair();
      const imagePath = join(dir, "cover.png");
      await writeFile(imagePath, PNG);
      const fs = getNodeFsSync() as unknown as {
        statSync: (p: string) => { ino?: number };
      };
      const originalStat = fs.statSync;
      fs.statSync = (p: string) => {
        const info = originalStat(p);
        return p === alias ? { ...info, ino: 0 } : info;
      };
      try {
        await expectRejects(
          () => importCoverArt(alias, imagePath),
          "ENVIRONMENT",
          "which file this is",
        );
      } finally {
        fs.statSync = originalStat;
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("publishes through a stable symlink to the captured recording", async () => {
      const { dir, targetA, targetB, alias, originalB } =
        await createAliasPair();
      const imagePath = join(dir, "cover.png");
      await writeFile(imagePath, PNG);
      try {
        await importCoverArt(alias, imagePath);
        expect(new Uint8Array(await readFile(targetB))).toStrictEqual(
          originalB,
        );
        const updated = new Uint8Array(await readFile(targetA));
        expect(updated).not.toStrictEqual(originalB);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
}
