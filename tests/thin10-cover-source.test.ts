/**
 * Thin-10: cover-art utilities capture BOTH source and destination generations
 * before their first await and verify the artwork-source descriptor against
 * its captured generation.
 */
import { rmSync, renameSync, unlinkSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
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
import { applyCoverArt, setBufferMode } from "../src/simple/index.ts";
import {
  copyCoverArt,
  importCoverArt,
  importPictureWithType,
} from "../src/file-utils/index.ts";
import { expectRejects } from "./_assert-helpers.ts";
import { useSimpleBackend } from "./simple-backend.ts";

const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";
const FLAC = "tests/test-files/flac/kiss-snippet.flac";
const PNG_A = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01,
]);
const PNG_B = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02,
]);

afterEach(() => {
  _resetPlatformIO();
});

function retargetingRead(
  watchedPath: string,
  targetB: string,
  onRetarget: () => void,
): PlatformIO {
  const real = getPlatformIO();
  return {
    ...real,
    async readFile(path, expectedIdentity) {
      if (path !== watchedPath) return real.readFile(path, expectedIdentity);
      onRetarget();
      await rm(watchedPath, { force: true });
      await rename(targetB, watchedPath);
      return await real.readFile(path, expectedIdentity);
    },
  };
}

async function audioTarget(
  dir: string,
): Promise<{ audioPath: string; original: Uint8Array }> {
  const audioPath = join(dir, "audio.flac");
  const original = new Uint8Array(await readFile(FLAC));
  await writeFile(audioPath, original);
  return { audioPath, original };
}

for (const backend of [
  { id: "wasi", bufferMode: false },
  { id: "emscripten", bufferMode: true },
] as const) {
  describe(`[${backend.id}] cover-art utility source identity`, () => {
    beforeAll(async () => {
      await useSimpleBackend(backend.bufferMode);
    });

    it("importCoverArt refuses a retargeted image source", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-img-"));
      try {
        const { audioPath, original } = await audioTarget(dir);
        const imagePath = join(dir, "cover.png");
        const imageB = join(dir, "other.png");
        await writeFile(imagePath, PNG_A);
        await writeFile(imageB, PNG_B);
        let retargeted = false;
        _setPlatformIOForTesting(
          retargetingRead(imagePath, imageB, () => {
            retargeted = true;
          }),
        );
        await expectRejects(
          () => importCoverArt(audioPath, imagePath, { mimeType: "image/png" }),
          FileOperationError,
          "changed while it was being read",
        );
        expect(retargeted).toStrictEqual(true);
        expect(new Uint8Array(await readFile(audioPath))).toStrictEqual(
          original,
        );
      } finally {
        _resetPlatformIO();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("importPictureWithType refuses a retargeted image source", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-img-"));
      try {
        const { audioPath, original } = await audioTarget(dir);
        const imagePath = join(dir, "cover.png");
        const imageB = join(dir, "other.png");
        await writeFile(imagePath, PNG_A);
        await writeFile(imageB, PNG_B);
        let retargeted = false;
        _setPlatformIOForTesting(
          retargetingRead(imagePath, imageB, () => {
            retargeted = true;
          }),
        );
        await expectRejects(
          () =>
            importPictureWithType(audioPath, imagePath, "BackCover", {
              mimeType: "image/png",
            }),
          FileOperationError,
          "changed while it was being read",
        );
        expect(retargeted).toStrictEqual(true);
        expect(new Uint8Array(await readFile(audioPath))).toStrictEqual(
          original,
        );
      } finally {
        _resetPlatformIO();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("copyCoverArt refuses a source audio retargeted before its open, including copyAll", async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-copy-"));
      try {
        const mp3 = new Uint8Array(await readFile(MP3));
        const sourceA = await applyCoverArt(mp3, PNG_A, "image/png");
        const sourceB = await applyCoverArt(mp3, PNG_B, "image/png");
        const targetPath = join(dir, "target.flac");
        const targetOriginal = new Uint8Array(await readFile(FLAC));
        await writeFile(targetPath, targetOriginal);

        for (const options of [{}, { copyAll: true }] as const) {
          const sourcePath = join(dir, "source.mp3");
          const sourceBPath = join(dir, "source-b.mp3");
          await writeFile(sourcePath, sourceA);
          await writeFile(sourceBPath, sourceB);
          setBufferMode(backend.bufferMode);
          const pending = copyCoverArt(sourcePath, targetPath, options);
          unlinkSync(sourcePath);
          renameSync(sourceBPath, sourcePath);
          await expectRejects(
            () => pending,
            FileOperationError,
            "changed while it was being read",
          );
          expect(
            new Uint8Array(await readFile(targetPath)),
            "target must not receive artwork from the replacement source",
          ).toStrictEqual(targetOriginal);
          rmSync(sourcePath, { force: true });
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
}
