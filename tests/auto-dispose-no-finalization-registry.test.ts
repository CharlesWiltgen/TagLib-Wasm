/**
 * @fileoverview The auto-dispose safety net must not break runtimes without
 * FinalizationRegistry (Cloudflare Workers / workerd). The registry is
 * best-effort; its absence means no automatic release, not a module-load
 * crash.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { FileHandle } from "../src/wasm.ts";

const destroy = vi.fn();
const handle = { destroy } as unknown as FileHandle;

describe("auto-dispose without FinalizationRegistry", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("registers and unregisters without throwing", async () => {
    vi.stubGlobal("FinalizationRegistry", undefined);
    vi.resetModules();

    // Dynamic import is the point: the module reads the global at load time,
    // so the stub must be in place before it is evaluated.
    const { registerAutoDispose, unregisterAutoDispose } =
      await import("../src/taglib/auto-dispose.ts");

    const target = {};
    expect(() => registerAutoDispose(target, handle)).not.toThrow();
    expect(() => unregisterAutoDispose(target)).not.toThrow();
    expect(destroy).not.toHaveBeenCalled();
  });
});
