/**
 * Parity coverage for the two AudioFile methods that had none (taglib-bjfo):
 * `isValid()` and `saveToFile()`. Each test runs the same scenario on both
 * backends inside a single case, so a divergence fails here rather than in
 * per-backend tests that cannot see the other side.
 */

import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import { expectRejects } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { cleanupTempFiles, createTempFile } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

afterAll(cleanupTempFiles);

describe("AudioFile parity: isValid", () => {
  it("reports a loaded fixture valid and rejects calls after dispose on both backends", async () => {
    const fixture = new Uint8Array(await readFile(FIXTURE_PATH.mp3));

    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(fixture.slice());
      try {
        expect(file.isValid(), `${backend}: valid fixture`).toStrictEqual(true);
      } finally {
        file.dispose();
      }
      // Both backends reject calls on a disposed handle. The error class is
      // backend-internal; only the throw is part of the public contract.
      expect(() => file.isValid(), `${backend}: disposed handle`).toThrow();
    }
  });
});

describe("AudioFile parity: saveToFile", () => {
  it("writes path-mode edits to a distinct target and leaves the source intact on both backends", async () => {
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));

    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const srcPath = await createTempFile(".mp3");
      const targetPath = await createTempFile(".mp3");
      await writeFile(srcPath, original);
      try {
        const file = await taglib.open(srcPath);
        try {
          file.tag().setTitle(`Parity ${backend}`);
          await file.saveToFile(targetPath);
        } finally {
          file.dispose();
        }

        const reopened = await taglib.open(
          new Uint8Array(await readFile(targetPath)),
        );
        try {
          expect(
            reopened.tag().title,
            `${backend}: target missing the edit`,
          ).toStrictEqual(`Parity ${backend}`);
        } finally {
          reopened.dispose();
        }

        expect(
          new Uint8Array(await readFile(srcPath)),
          `${backend}: saveToFile(target) mutated the source`,
        ).toStrictEqual(original);
      } finally {
        await rm(srcPath).catch(() => {});
        await rm(targetPath).catch(() => {});
      }
    }
  });

  it("throws FileOperationError when no path is available on both backends", async () => {
    const fixture = new Uint8Array(await readFile(FIXTURE_PATH.mp3));

    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(fixture.slice());
      try {
        await expectRejects(
          () => file.saveToFile(),
          FileOperationError,
          "No file path available",
        );
      } finally {
        file.dispose();
      }
    }
  });
});
