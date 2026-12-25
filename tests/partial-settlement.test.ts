/**
 * Partial-save settlement shares the full-handle render outcome: a failed
 * render invalidates both the live and fresh handles.
 */
import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { requireFileIdentity } from "../src/utils/file.ts";
import {
  createPartialBacking,
  saveInMemory,
} from "../src/taglib/persistence.ts";
import { savePartial } from "../src/taglib/partial-save.ts";
import type { WasmFileHandle } from "../src/wasm.ts";
import { expectRejects, expectThrows } from "./_assert-helpers.ts";
import { cleanupTempFiles, createTempFile } from "./test-utils.ts";

function fakeHandle(save: () => void) {
  let invalidated = false;
  const handle = {
    isValid: () => !invalidated,
    isEdited: () => true,
    invalidate: () => {
      invalidated = true;
    },
    save,
    getBuffer: () => new Uint8Array(0),
    destroy: () => {},
  } as unknown as WasmFileHandle;
  return { handle, wasInvalidated: () => invalidated };
}

async function runPartialRender(save: () => void, inPlace: boolean) {
  const source = await createTempFile(".mp3");
  const target = inPlace ? source : await createTempFile(".mp3");
  const original = new Uint8Array([1, 2, 3]);
  await writeFile(source, original);
  await writeFile(target, original);
  const fresh = fakeHandle(save);
  const live = fakeHandle(() => {});
  const backing = createPartialBacking(
    source,
    source,
    { totalSize: original.length },
    4096,
    1024,
    requireFileIdentity(source),
  );
  try {
    await expectRejects(
      () =>
        savePartial({
          handle: () => live.handle,
          backing,
          target,
          options: undefined,
          createHandle: () => fresh.handle,
        }),
      "SAVE_REFUSED",
      "content-not-made: The save was refused: Its new content could not be made",
    );
    return {
      sourceBytes: new Uint8Array(await readFile(source)),
      targetBytes: new Uint8Array(await readFile(target)),
      liveInvalidated: live.wasInvalidated(),
      freshInvalidated: fresh.wasInvalidated(),
    };
  } finally {
    await rm(source).catch(() => {});
    await rm(target).catch(() => {});
  }
}

describe("partial-save render outcome", () => {
  it.each([
    ["its own file", true],
    ["another file", false],
  ])(
    "is lost, and the open file keeps its edits, for %s",
    async (_, inPlace) => {
      const result = await runPartialRender(() => {
        throw new Error("render failed");
      }, inPlace);
      expect(result.liveInvalidated).toStrictEqual(false);
      expect(result.freshInvalidated).toStrictEqual(true);
      expect(result).toMatchObject({
        sourceBytes: new Uint8Array([1, 2, 3]),
        targetBytes: new Uint8Array([1, 2, 3]),
      });
    },
  );
});

describe("a save that leaves nothing", () => {
  it("fails, and is not written", () => {
    const { handle, wasInvalidated } = fakeHandle(() => {});
    const empty = Object.assign(handle, {
      isEdited: () => true,
      getBufferSize: () => 0,
    });
    expectThrows(
      () => saveInMemory(empty, undefined, "/a.mp3"),
      "SAVE_FAILED",
      "empty file",
    );
    expect(wasInvalidated()).toBe(true);
  });
});

describe("a file that was saved, but not loaded again", () => {
  it("is told as such, with the reason and the path", async () => {
    const source = await createTempFile(".mp3");
    await writeFile(source, new Uint8Array([1, 2, 3]));
    const reason = new Error("out of memory");
    const failing = () => {
      throw reason;
    };
    const live = Object.assign(fakeHandle(() => {}).handle, {
      nativeClass: () => 1,
      loadFromBufferLike: failing,
      loadPartialLike: failing,
    });
    const fresh = Object.assign(fakeHandle(() => {}).handle, {
      getBuffer: () => new Uint8Array([7, 7, 7]),
      getBufferSize: () => 3,
    });
    const error = await expectRejects(
      () =>
        savePartial({
          handle: () => live,
          backing: createPartialBacking(
            source,
            source,
            { totalSize: 3 },
            4096,
            1024,
            requireFileIdentity(source),
          ),
          target: source,
          options: undefined,
          createHandle: () => fresh,
        }),
      "HANDLE_INVALIDATED",
      "The file was saved, but",
    );
    expect([
      error.path,
      error.cause,
      new Uint8Array(await readFile(source)),
      live.isValid(),
    ]).toStrictEqual([source, reason, new Uint8Array([7, 7, 7]), false]);
  });
});

afterAll(cleanupTempFiles);
