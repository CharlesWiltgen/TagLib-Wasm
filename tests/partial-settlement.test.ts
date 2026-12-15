/**
 * Partial-save settlement shares the full-handle render outcome: a named
 * pre-write refusal leaves the live handle valid while a failed render
 * invalidates it.
 */
import { afterAll, describe, expect, it } from "vite-plus/test";
import { readFile, rm, writeFile } from "node:fs/promises";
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
    undefined,
    { totalSize: original.length },
    4096,
    1024,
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
  it("leaves the live handle valid on a named pre-write refusal", async () => {
    const result = await runPartialRender({
      status: "refused",
      message: "pre-write refusal",
    });
    expect(result.liveInvalidated).toStrictEqual(false);
    expect(result.freshInvalidated).toStrictEqual(false);
    expect(result.targetBytes).toStrictEqual(result.sourceBytes);
  });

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
