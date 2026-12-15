/**
 * Thin-9: in-place file utilities bind one destination generation. A symlink
 * retargeted to another recording during the destination read (and restored
 * before publication) must fail instead of publishing edited B over A.
 */
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { FileOperationError } from "../src/errors.ts";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
  type PlatformIO,
} from "../src/runtime/platform-io.ts";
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

afterEach(() => {
  _resetPlatformIO();
});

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

function retargetingRead(
  alias: string,
  targetA: string,
  targetB: string,
  onRetarget: () => void,
): PlatformIO {
  const real = getPlatformIO();
  const swap = async (target: string) => {
    await rm(alias, { force: true });
    await symlink(target, alias);
  };
  return {
    ...real,
    async readFile(path, expectedIdentity) {
      if (path !== alias) return real.readFile(path, expectedIdentity);
      onRetarget();
      await swap(targetB);
      try {
        return await real.readFile(path, expectedIdentity);
      } finally {
        await swap(targetA);
      }
    },
  };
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

for (const backend of [
  { id: "wasi", bufferMode: false },
  { id: "emscripten", bufferMode: true },
] as const) {
  describe(`[${backend.id}] in-place utility destination identity`, () => {
    beforeAll(async () => {
      await useSimpleBackend(backend.bufferMode);
    });

    it("importCoverArt refuses a temporarily retargeted destination", async () => {
      const { dir, targetA, targetB, alias, originalA, originalB } =
        await createAliasPair();
      const imagePath = join(dir, "cover.png");
      await writeFile(imagePath, PNG);
      let retargeted = false;
      try {
        _setPlatformIOForTesting(
          retargetingRead(alias, targetA, targetB, () => {
            retargeted = true;
          }),
        );
        await expectRejects(
          () => importCoverArt(alias, imagePath),
          FileOperationError,
          "changed while it was being read",
        );
        expect(retargeted).toStrictEqual(true);
        expect(new Uint8Array(await readFile(targetA))).toStrictEqual(
          originalA,
        );
        expect(new Uint8Array(await readFile(targetB))).toStrictEqual(
          originalB,
        );
      } finally {
        _resetPlatformIO();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("importPictureWithType refuses a temporarily retargeted destination", async () => {
      const { dir, targetA, targetB, alias, originalA, originalB } =
        await createAliasPair();
      const imagePath = join(dir, "cover.png");
      await writeFile(imagePath, PNG);
      let retargeted = false;
      try {
        _setPlatformIOForTesting(
          retargetingRead(alias, targetA, targetB, () => {
            retargeted = true;
          }),
        );
        await expectRejects(
          () => importPictureWithType(alias, imagePath, "BackCover"),
          FileOperationError,
          "changed while it was being read",
        );
        expect(retargeted).toStrictEqual(true);
        expect(new Uint8Array(await readFile(targetA))).toStrictEqual(
          originalA,
        );
        expect(new Uint8Array(await readFile(targetB))).toStrictEqual(
          originalB,
        );
      } finally {
        _resetPlatformIO();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("copyCoverArt refuses a temporarily retargeted destination", async () => {
      const { dir, targetA, targetB, alias, originalA, originalB } =
        await createAliasPair();
      const sourcePath = join(dir, "source.mp3");
      const sourceBytes = await applyCoverArt(
        new Uint8Array(await readFile(MP3)),
        PNG,
        "image/png",
      );
      await writeFile(sourcePath, sourceBytes);
      try {
        for (const options of [{}, { copyAll: true }] as const) {
          let retargeted = false;
          _setPlatformIOForTesting(
            retargetingRead(alias, targetA, targetB, () => {
              retargeted = true;
            }),
          );
          await expectRejects(
            () => copyCoverArt(sourcePath, alias, options),
            FileOperationError,
            "changed while it was being read",
          );
          expect(retargeted).toStrictEqual(true);
          _resetPlatformIO();
          expect(new Uint8Array(await readFile(targetA))).toStrictEqual(
            originalA,
          );
          expect(new Uint8Array(await readFile(targetB))).toStrictEqual(
            originalB,
          );
        }
      } finally {
        _resetPlatformIO();
        await rm(dir, { recursive: true, force: true });
      }
    });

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
          FileOperationError,
          "identity",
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
