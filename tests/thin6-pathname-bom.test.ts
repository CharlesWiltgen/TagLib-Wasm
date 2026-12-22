/**
 * Thin-6 pathname BOM: two recordings whose paths differ only by a leading
 * U+FEFF path segment must stay distinct on both backends. The WASI host's
 * pathname decode must preserve U+FEFF instead of stripping it as a BOM.
 */

import { basicTagFromProperties } from "../src/utils/basic-tag.ts";
import { describe, expect, it } from "vite-plus/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TagLib } from "../src/taglib.ts";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { WasiToTagLibAdapter } from "../src/runtime/wasi-adapter/adapter.ts";
import { contentBytes } from "../src/utils/publish.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BOM = "\uFEFF";

async function titledMp3(title: string): Promise<Uint8Array> {
  const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
  const file = await tl.open(new Uint8Array(await readFile(FIXTURE_PATH.mp3)), {
    partial: false,
  });
  try {
    file.tag().setTitle(title);
    expect(file.save()).toStrictEqual(true);
    return Uint8Array.from(file.getFileBuffer());
  } finally {
    file.dispose();
  }
}

async function makeRecordings(): Promise<{
  base: string;
  plainPath: string;
  bomPath: string;
  plainBytes: Uint8Array;
  bomBytes: Uint8Array;
}> {
  const base = await mkdtemp(join(tmpdir(), "taglib-bom-path-"));
  const plainDir = join(base, "music");
  const bomDir = join(base, `${BOM}music`);
  await mkdir(plainDir);
  await mkdir(bomDir);
  const plainBytes = await titledMp3("Plain Song");
  const bomBytes = await titledMp3("BOM Song");
  const plainPath = join(plainDir, "song.mp3");
  const bomPath = join(bomDir, "song.mp3");
  await writeFile(plainPath, plainBytes);
  await writeFile(bomPath, bomBytes);
  return { base, plainPath, bomPath, plainBytes, bomBytes };
}

describe("WASI pathname BOM preservation", () => {
  it("Emscripten opens the two distinct recordings by their exact paths", async () => {
    const { base, plainPath, bomPath, plainBytes, bomBytes } =
      await makeRecordings();
    try {
      const tl = await TagLib.initialize({ forceWasmType: "emscripten" });
      for (const [path, title, bytes] of [
        [plainPath, "Plain Song", plainBytes],
        [bomPath, "BOM Song", bomBytes],
      ] as const) {
        const file = await tl.open(path, { partial: false });
        try {
          expect(file.tag().title).toStrictEqual(title);
          expect(file.getFileBuffer()).toStrictEqual(bytes);
        } finally {
          file.dispose();
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("WASI opens the BOM-prefixed path, not the BOM-stripped twin", async () => {
    const { base, plainBytes, bomBytes } = await makeRecordings();
    try {
      using wasi = await loadWasiHost({
        wasmPath: "build/taglib-wasi.wasm",
        preopens: { "/": base },
      });
      const adapter = new WasiToTagLibAdapter(wasi);
      for (const [virtualPath, title, bytes] of [
        ["/music/song.mp3", "Plain Song", plainBytes],
        [`/${BOM}music/song.mp3`, "BOM Song", bomBytes],
      ] as const) {
        const { handle } = await adapter.loadAudioPath(
          virtualPath,
          virtualPath,
        );
        try {
          expect(
            basicTagFromProperties(handle.getProperties()).title,
          ).toStrictEqual(title);
          expect(contentBytes(handle.pathContent!()!)).toStrictEqual(bytes);
        } finally {
          handle.destroy();
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
