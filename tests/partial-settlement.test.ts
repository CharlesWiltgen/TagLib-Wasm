/**
 * Partial-save settlement shares the full-handle render outcome: a failed
 * render invalidates both the live and fresh handles.
 */
import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { requireFileIdentity } from "../src/utils/file.ts";
import { createPartialBacking } from "../src/taglib/persistence.ts";
import { savePartial } from "../src/taglib/partial-save.ts";
import type { RenderOutcome, WasmFileHandle } from "../src/wasm.ts";
import { FileOperationError } from "../src/errors.ts";
import { expectRejects } from "./_assert-helpers.ts";
import { cleanupTempFiles, createTempFile } from "./test-utils.ts";

function fakeHandle(outcome: RenderOutcome) {
  let invalidated = false;
  const handle = {
    isValid: () => !invalidated,
    isEdited: () => true,
    invalidate: () => {
      invalidated = true;
    },
    save: () => outcome,
    getBuffer: () => new Uint8Array(0),
    destroy: () => {},
  } as unknown as WasmFileHandle;
  return { handle, wasInvalidated: () => invalidated };
}

async function runPartialRender(outcome: RenderOutcome) {
  const source = await createTempFile(".mp3");
  const target = await createTempFile(".mp3");
  const original = new Uint8Array([1, 2, 3]);
  await writeFile(source, original);
  await writeFile(target, original);
  const fresh = fakeHandle(outcome);
  const live = fakeHandle({ status: "saved" });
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
      FileOperationError,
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
  it("invalidates the live handle on a failed fresh render", async () => {
    const result = await runPartialRender({
      status: "failed",
      error: new Error("render failed"),
    });
    expect(result.liveInvalidated).toStrictEqual(true);
    expect(result.freshInvalidated).toStrictEqual(true);
    expect(result.targetBytes).toStrictEqual(result.sourceBytes);
  });
});

afterAll(cleanupTempFiles);
