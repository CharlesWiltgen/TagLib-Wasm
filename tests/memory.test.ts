/**
 * @fileoverview Memory management tests for TagLib-Wasm
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile, stat } from "node:fs/promises";
import { TagLib } from "../src/index.ts";
import type { TagLibModule } from "../src/wasm.ts";
import { TEST_FILES } from "./test-utils.ts";

const TEST_FILE = TEST_FILES.mp3;

/** TagLib keeps its Wasm module private; the memory test reads its heap. */
type TagLibWithModule = {
  module?: { HEAP8?: { byteLength: number } };
};

/** Embind class instances expose `isDeleted()` after `.delete()`. */
interface Deletable {
  isDeleted(): boolean;
}

describe("Memory Management", () => {
  it("dispose() prevents memory accumulation", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });

    const getHeapSize = (): number => {
      const internal = taglib as unknown as TagLibWithModule;
      return internal.module?.HEAP8?.byteLength ?? 0;
    };

    const initialHeap = getHeapSize();

    for (let i = 0; i < 10; i++) {
      const audioFile = await taglib.open(TEST_FILE);
      const tag = audioFile.tag();

      const _ = tag.title;
      const __ = tag.artist;
      const ___ = tag.album;

      audioFile.dispose();
    }

    const finalHeap = getHeapSize();

    if (initialHeap > 0 && finalHeap > 0) {
      const growth = finalHeap - initialHeap;
      const growthMB = growth / 1024 / 1024;
      console.log(
        `Heap growth after 10 open/dispose cycles: ${growthMB.toFixed(2)}MB`,
      );

      expect(
        growthMB < 1,
        `Excessive heap growth: ${growthMB.toFixed(2)}MB`,
      ).toStrictEqual(true);
    }
  });

  // Embind gives every class instance a `.delete()` but installs GC
  // finalizers only for smart-pointer handles (attachFinalizer checks
  // `$$.smartPtr`), while createFileHandle() returns a RAW pointer. Every
  // native allocation this module makes — the FileHandle itself and the
  // TagWrapper/AudioPropertiesWrapper value copies — must therefore be
  // released deterministically, not left to GC. Tracking the real objects'
  // isDeleted() proves reclamation; heap size cannot (the initial memory is
  // far larger than any leak these cycles could accumulate).
  it("open/dispose cycles release every native handle and wrapper", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const tagModule = (taglib as unknown as { module: TagLibModule }).module;
    const handles: Deletable[] = [];
    const wrappers: Deletable[] = [];
    const createHandle = tagModule.createFileHandle.bind(tagModule);
    tagModule.createFileHandle = () => {
      const raw = createHandle();
      handles.push(raw as unknown as Deletable);
      // Record every native wrapper the adapter requests; the adapter owns
      // each one and must delete it before returning.
      return new Proxy(raw, {
        get(target, prop, receiver) {
          if (prop === "getTag" || prop === "getAudioProperties") {
            const read = Reflect.get(target, prop, receiver) as () => unknown;
            return () => {
              const wrapper = read.call(target);
              if (wrapper) wrappers.push(wrapper as Deletable);
              return wrapper;
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          // Reflect hands back an untyped method; keep it bound to the native
          // target and give the proxy a non-any return type.
          const method = value as (...args: unknown[]) => unknown;
          return (...args: unknown[]): unknown => method.apply(target, args);
        },
      });
    };

    const audioData = new Uint8Array(await readFile(TEST_FILE));
    for (let i = 0; i < 200; i++) {
      const audioFile = await taglib.open(audioData);
      void audioFile.tag().title;
      audioFile.audioProperties();
      audioFile.setProperty("artist", "Cycle Artist");
      audioFile.dispose();
      audioFile.dispose(); // disposal must stay idempotent
    }

    expect(handles.length).toStrictEqual(200);
    expect(wrappers.length).toBeGreaterThan(0);
    for (const wrapper of wrappers) {
      expect(wrapper.isDeleted()).toStrictEqual(true);
    }
    for (const handle of handles) {
      expect(handle.isDeleted()).toStrictEqual(true);
    }
  });

  it("dispose() can be called multiple times safely", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
    const audioFile = await taglib.open(TEST_FILE);

    audioFile.dispose();

    audioFile.dispose();

    audioFile.dispose();

    try {
      audioFile.tag();
    } catch (e) {
      console.log(
        "Expected error after dispose:",
        e instanceof Error ? e.message : String(e),
      );
    }
  });

  it("memory usage scales with file size", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });

    const files = [
      TEST_FILES.wav, // Larger
      TEST_FILES.mp3, // Smaller
    ];

    const getHeapSize = (): number => {
      const internal = taglib as unknown as TagLibWithModule;
      return internal.module?.HEAP8?.byteLength ?? 0;
    };

    for (const file of files) {
      const beforeOpen = getHeapSize();

      const audioFile = await taglib.open(file);
      const afterOpen = getHeapSize();

      const fileInfo = await stat(file);
      const fileSizeMB = fileInfo.size / 1024 / 1024;

      audioFile.dispose();
      const afterDispose = getHeapSize();

      if (beforeOpen > 0) {
        const loadIncrease = (afterOpen - beforeOpen) / 1024 / 1024;
        const disposeDecrease = (afterOpen - afterDispose) / 1024 / 1024;

        console.log(`File: ${file} (${fileSizeMB.toFixed(2)}MB)`);
        console.log(`  Load increase: ${loadIncrease.toFixed(2)}MB`);
        console.log(`  Dispose freed: ${disposeDecrease.toFixed(2)}MB`);
      }
    }
  });
});
