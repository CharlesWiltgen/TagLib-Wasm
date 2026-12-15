/**
 * Thin-6 batch path binding: a per-input path-binding failure follows the
 * batch's continuation policy instead of rejecting the whole batch, and valid
 * inputs still process. The Windows drive-relative rejection is injected by
 * switching the platform/cwd view for the duration of the batch call.
 */

import { beforeAll, describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import {
  editTagsBatch,
  readTags,
  readTagsBatch,
  writeTagsBatch,
} from "../src/simple/index.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { useSimpleBackend } from "./simple-backend.ts";

/** Run `fn` with the platform/cwd view of a Windows host on drive C:. */
async function withWindowsBinding<T>(fn: () => Promise<T>): Promise<T> {
  const originalCwd = Object.getOwnPropertyDescriptor(process, "cwd");
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
  process.cwd = () => "C:\\work";
  try {
    return await fn();
  } finally {
    if (originalCwd !== undefined) {
      Object.defineProperty(process, "cwd", originalCwd);
    }
    if (originalPlatform !== undefined) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
  }
}

function runScenarios(): void {
  it.skipIf(process.platform === "win32")(
    "writeTagsBatch records binding failures per input and processes valid ones",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-batch-bind-"));
      const originalCwd = process.cwd();
      // POSIX treats backslashes as filename bytes, so this literal name is
      // the file the Windows-bound path resolves to. The `..` segment makes
      // the WASI backend take its buffer route (the host path needs
      // filesystem resolution) so both backends read the same host file.
      const virtualPath = "C:\\work\\..\\work\\song.mp3";
      const validPath = join(dir, virtualPath);
      await writeFile(
        validPath,
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      process.chdir(dir);
      try {
        await withWindowsBinding(async () => {
          const result = await writeTagsBatch([
            { path: "D:bad.mp3", tags: { title: "Bad" } },
            {
              path: virtualPath,
              tags: { title: "Bound Good" },
            },
          ]);
          expect(result.items.map((item) => item.status)).toStrictEqual([
            "error",
            "ok",
          ]);
          expect(result.items[0]?.path).toStrictEqual("D:bad.mp3");
          expect(result.items[1]?.path).toStrictEqual(
            "C:\\work\\..\\work\\song.mp3",
          );
        });
      } finally {
        process.chdir(originalCwd);
        try {
          const tags = await readTags(validPath);
          expect(tags.title).toStrictEqual(["Bound Good"]);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "editTagsBatch records binding failures per input and processes valid ones",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-batch-bind-"));
      const originalCwd = process.cwd();
      const virtualPath = "C:\\work\\..\\work\\edit.mp3";
      const validPath = join(dir, virtualPath);
      await writeFile(
        validPath,
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      process.chdir(dir);
      try {
        await withWindowsBinding(async () => {
          const result = await editTagsBatch(
            ["D:bad.mp3", virtualPath],
            (file) => file.tag().setTitle("Edited Good"),
          );
          expect(result.items.map((item) => item.status)).toStrictEqual([
            "error",
            "ok",
          ]);
        });
      } finally {
        process.chdir(originalCwd);
        try {
          const tags = await readTags(validPath);
          expect(tags.title).toStrictEqual(["Edited Good"]);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "readTagsBatch records binding failures per input and processes valid ones",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-batch-bind-"));
      const originalCwd = process.cwd();
      const virtualPath = "C:\\work\\..\\work\\read.mp3";
      const validPath = join(dir, virtualPath);
      await writeFile(
        validPath,
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      process.chdir(dir);
      try {
        await withWindowsBinding(async () => {
          const result = await readTagsBatch(["D:bad.mp3", virtualPath]);
          expect(result.items.map((item) => item.status)).toStrictEqual([
            "error",
            "ok",
          ]);
          if (result.items[1]?.status === "ok") {
            expect(result.items[1].data.title).toStrictEqual(["Kiss"]);
          }
        });
      } finally {
        process.chdir(originalCwd);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "continueOnError=false rejects a binding failure",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "taglib-batch-bind-"));
      const originalCwd = process.cwd();
      process.chdir(dir);
      try {
        await withWindowsBinding(async () => {
          await expect(
            writeTagsBatch([{ path: "D:bad.mp3", tags: { title: "X" } }], {
              continueOnError: false,
            }),
          ).rejects.toThrow(/drive/);
        });
      } finally {
        process.chdir(originalCwd);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
}

describe("batch binding failures [wasi]", () => {
  beforeAll(() => useSimpleBackend(false));
  runScenarios();
});

describe("batch binding failures [emscripten]", () => {
  beforeAll(() => useSimpleBackend(true));
  runScenarios();
});
