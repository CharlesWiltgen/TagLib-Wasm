/**
 * @fileoverview Memory management tests for TagLib-Wasm
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile, stat } from "node:fs/promises";
import { TagLib } from "../src/index.ts";
import { TEST_FILES } from "./test-utils.ts";
import { cppOf } from "./wasi-test-helpers.ts";

const TEST_FILE = TEST_FILES.mp3;

/** TagLib keeps its Wasm module private; the memory test reads its heap. */
type TagLibWithModule = {
  module?: { HEAP8?: { byteLength: number } };
};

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

  it.each(["wasi", "emscripten"] as const)(
    "[%s] open/dispose cycles release every file",
    async (type) => {
      const taglib = await TagLib.initialize({ forceWasmType: type });
      const audioData = new Uint8Array(await readFile(TEST_FILE));
      for (let i = 0; i < 200; i++) {
        const audioFile = await taglib.open(audioData);
        void audioFile.tag().title;
        audioFile.audioProperties();
        audioFile.setProperty("artist", "Cycle Artist");
        expect(cppOf(taglib).tl_live_handle_count()).toBe(1);
        audioFile.dispose();
        audioFile.dispose(); // disposal must stay idempotent
      }
      expect(cppOf(taglib).tl_live_handle_count()).toBe(0);
    },
  );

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
