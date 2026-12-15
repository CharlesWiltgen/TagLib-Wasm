// Auto-dispose safety net (taglib-t4sn): a FinalizationRegistry must release
// the underlying FileHandle when an AudioFile wrapper becomes unreachable
// without an explicit dispose(). Without it, a forgotten wrapper leaks the
// native resource (Wasm C++ object on Emscripten, file buffers on WASI) — the
// exact pattern tuneup's engine worker hit in its write path.
//
// GC contract: this file requires --expose-gc (wired into vite.config.ts,
// ci.yml and sonarcloud.yml). The test fails loudly without
// the flag rather than skipping, so a config regression cannot turn this
// guard into decoration.
import { expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { TagLib as TagLibType } from "../src/taglib/taglib-class.ts";
import type { MutableTag } from "../src/taglib/mutable-tag.ts";
import { readFixture } from "./backend-adapter.ts";
import type { Format } from "./shared-fixtures.ts";

function forceGc(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) {
    throw new Error(
      "auto-dispose test requires --expose-gc on the vitest invocation (vite.config.ts test.execArgv)",
    );
  }
  gc();
}

/** The @internal FileHandle every AudioFile wrapper owns. */
interface DisposableHandle {
  destroyed?: boolean;
  destroy(): void;
}

async function flushMacrotask(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(() => resolve(), 0);
  await promise;
}

/**
 * Open a fixture and return ONLY the underlying FileHandle. The wrapper is a
 * local that dies when this function returns — it must be unreachable from
 * that point on, so the FinalizationRegistry entry can fire.
 */
async function openAndDrop(
  taglib: TagLibType,
  fixture: Format,
): Promise<DisposableHandle> {
  const wrapper = await taglib.open(await readFixture(fixture));
  // The test observes release state through the @internal handle.
  const wrapperWithHandle = wrapper as unknown as {
    fileHandle: DisposableHandle;
  };
  return wrapperWithHandle.fileHandle;
}

async function waitForDisposal(handle: DisposableHandle): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    forceGc();
    // FinalizationRegistry callbacks run as microtasks after a GC; a macrotask
    // boundary ensures they have been delivered.
    await flushMacrotask();
    if (handle.destroyed) return true;
  }
  return false;
}

for (const wasmType of ["wasi", "emscripten"] as const) {
  it(`dropped wrapper is auto-disposed by the FinalizationRegistry [${wasmType}]`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: wasmType });
    const handle = await openAndDrop(taglib, "mp3");
    expect(handle.destroyed, "handle should start alive").toStrictEqual(false);
    const disposed = await waitForDisposal(handle);
    expect(
      disposed,
      "FileHandle must be destroyed once the wrapper is unreachable",
    ).toStrictEqual(true);
  });
}

it("explicit dispose() destroys the handle and destroy() is idempotent", async () => {
  const taglib = await TagLib.initialize();
  const wrapper = await taglib.open(await readFixture("mp3"));
  const wrapperWithHandle = wrapper as unknown as {
    fileHandle: DisposableHandle;
  };
  const handle = wrapperWithHandle.fileHandle;
  wrapper.dispose();
  expect(
    handle.destroyed,
    "explicit dispose destroys the handle",
  ).toStrictEqual(true);
  // The double-destroy path is the contract that matters: a finalizer
  // racing an explicit dispose, or the open()-failure path, may call
  // destroy() twice. Both backends must be idempotent — no throw, state
  // stays destroyed. (Unregister-then-destroy ordering is unobservable
  // through this API because of that idempotency, so this asserts the
  // invariant the ordering exists to protect.)
  wrapper.dispose();
  handle.destroy();
  expect(handle.destroyed, "destroy() is idempotent").toStrictEqual(true);
});

for (const wasmType of ["wasi", "emscripten"] as const) {
  it(`[${wasmType}] a retained MutableTag keeps its owning AudioFile alive`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: wasmType });
    let tag: MutableTag | undefined;
    const handle = await (async () => {
      const wrapper = await taglib.open(await readFixture("mp3"));
      const wrapperWithHandle = wrapper as unknown as {
        fileHandle: DisposableHandle;
      };
      tag = wrapper.tag();
      return wrapperWithHandle.fileHandle;
    })();
    for (let i = 0; i < 3; i++) {
      forceGc();
      await flushMacrotask();
    }
    expect(
      handle.destroyed,
      "the tag facade must retain the wrapper registered for auto-disposal",
    ).toStrictEqual(false);
    expect(tag?.title).toStrictEqual("Kiss");
    tag?.setTitle("Retained");
    expect(tag?.title).toStrictEqual("Retained");

    tag = undefined;
    const disposed = await waitForDisposal(handle);
    expect(
      disposed,
      "releasing the last tag reference must let the wrapper auto-dispose",
    ).toStrictEqual(true);
  });

  it(`[${wasmType}] explicit dispose invalidates a retained MutableTag`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: wasmType });
    const wrapper = await taglib.open(await readFixture("mp3"));
    const wrapperWithHandle = wrapper as unknown as {
      fileHandle: DisposableHandle;
    };
    const handle = wrapperWithHandle.fileHandle;
    const tag = wrapper.tag();
    wrapper.dispose();
    expect(handle.destroyed).toStrictEqual(true);
    expect(() => tag.title).toThrow();
    expect(() => tag.setTitle("After dispose")).toThrow();
  });
}
