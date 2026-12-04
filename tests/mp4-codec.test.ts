/**
 * @fileoverview MP4 codec mapping across the extended Codec enum (taglib 2.3.2).
 *
 * TagLib 2.3.2 detects AC-3/E-AC-3/DTS/FLAC/Opus sample entries in MP4; before
 * that every non-ALAC track read as "AAC" on the WASI shim and "unknown" on
 * Emscripten. Both shims now map the full enum (src/capi/taglib_audio_props.cpp
 * and build/taglib_embind.cpp — twins, kept in sync).
 *
 * `codecId` is the raw sample-entry four-CC (taglib-0zuq): the friendly
 * `codec` name is lossy for names the Codec enum lacks, so both are asserted.
 *
 * Fixtures are 0.2s of silence muxed by ffmpeg; regenerate with
 * `tests/test-files/_gen/make-mp4-codec-fixtures.sh --regen`. DTS has no
 * fixture: ffmpeg's mov muxer cannot emit a dtsc/dtse/dtsh/dtsl sample entry
 * (it falls back to a generic mp4a+esds, which TagLib reads as AAC), so that
 * enum branch is exercised by the same switch without a real file.
 *
 * Observed failing against the pre-fix binaries (2026-09-16): with HEAD's
 * build/taglib-web.wasm (sha256 389636f5…) and build/taglib-wasi.wasm
 * (d4662048…) all eight instances read "AAC"/"unknown" instead.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { forEachBackend } from "./backend-adapter.ts";

const FIXTURE_DIR = join("tests", "test-files", "mp4");

const CASES = [
  { file: "ac3.m4a", codec: "AC-3", codecId: "ac-3", isLossless: false },
  { file: "eac3.m4a", codec: "E-AC-3", codecId: "ec-3", isLossless: false },
  { file: "alac.m4a", codec: "ALAC", codecId: "alac", isLossless: true },
  { file: "flac.m4a", codec: "FLAC", codecId: "fLaC", isLossless: true },
  { file: "opus.m4a", codec: "Opus", codecId: "Opus", isLossless: false },
  // The standard M4A fixture is AAC; kept separate from the generated set.
  {
    file: "kiss-snippet.m4a",
    codec: "AAC",
    codecId: "mp4a",
    isLossless: false,
  },
] as const;

forEachBackend("MP4 codec mapping", (adapter) => {
  beforeAll(async () => {
    await adapter.init();
  });

  afterAll(async () => {
    await adapter.dispose();
  });

  for (const { file, codec, codecId, isLossless } of CASES) {
    it(`reports ${codec}/${codecId} for an MP4 carrying a ${codec} track`, async () => {
      const buffer = new Uint8Array(await readFile(join(FIXTURE_DIR, file)));
      const props = await adapter.readExtendedAudioProperties(buffer, "m4a");
      expect(props.containerFormat).toStrictEqual("MP4");
      expect(props.codec).toStrictEqual(codec);
      expect(props.codecId).toStrictEqual(codecId);
      expect(props.isLossless).toStrictEqual(isLossless);
    });
  }

  it("omits codecId outside an MP4 container", async () => {
    const buffer = new Uint8Array(
      await readFile(join("tests", "test-files", "mp3", "kiss-snippet.mp3")),
    );
    const props = await adapter.readExtendedAudioProperties(buffer, "mp3");
    expect(props.containerFormat).toStrictEqual("MP3");
    expect(props.codecId).toBeUndefined();
  });
});
