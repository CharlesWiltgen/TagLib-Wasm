/**
 * @fileoverview Ogg flavors: getFormat() distinguishes Vorbis, FLAC, Speex and
 * Opus inside the Ogg container.
 *
 * `FileType` declares "OGG" (Vorbis), "OggFLAC" and "SPEEX" as distinct
 * members (src/types/audio-formats.ts), but both backends reported "OGG" for
 * FLAC-in-Ogg and Speex, making the two declared members unreachable and an
 * Ogg FLAC file indistinguishable from Ogg Vorbis through `getFormat()`
 * (taglib-f6a3).
 *
 * The WASI backend reported container "OGG" with codec "FLAC"/"Speex" for those,
 * and the Emscripten backend mapped both classes to the OGG file type. Now
 * src/capi/taglib_file_type.cpp decides for both.
 *
 * Fixtures are 2s of kiss-snippet run through ffmpeg + flac --ogg / speexenc;
 * regenerate with `tests/test-files/_gen/make-codec-identity-fixtures.sh`.
 *
 * Observed failing against the pre-fix sources/binaries (2026-09-18): both
 * backends returned "OGG" for kiss-snippet-flac.oga and kiss-snippet.spx — see
 * the ticket's recorded output.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { forEachBackend } from "./backend-adapter.ts";

const FIXTURE_DIR = join("tests", "test-files");

/** One case per Ogg sub-codec, all four sharing the OGG container. */
const CASES = [
  {
    file: join("ogg", "kiss-snippet.ogg"),
    ext: "ogg",
    format: "OGG",
    codec: "Vorbis",
    isLossless: false,
  },
  {
    file: join("oga", "kiss-snippet-flac.oga"),
    ext: "oga",
    format: "OggFLAC",
    codec: "FLAC",
    isLossless: true,
  },
  {
    file: join("speex", "kiss-snippet.spx"),
    ext: "spx",
    format: "SPEEX",
    codec: "Speex",
    isLossless: false,
  },
  {
    file: join("opus", "kiss-snippet.opus"),
    ext: "opus",
    format: "OPUS",
    codec: "Opus",
    isLossless: false,
  },
] as const;

forEachBackend("Ogg flavor labels", (adapter) => {
  beforeAll(async () => {
    await adapter.init();
  });

  afterAll(async () => {
    await adapter.dispose();
  });

  for (const { file, ext, format, codec, isLossless } of CASES) {
    it(`reports ${format} for ${file}`, async () => {
      const buffer = new Uint8Array(await readFile(join(FIXTURE_DIR, file)));

      const props = await adapter.readExtendedAudioProperties(buffer, ext);
      expect(props.containerFormat).toStrictEqual("OGG");
      expect(props.codec).toStrictEqual(codec);
      expect(props.isLossless).toStrictEqual(isLossless);

      expect(await adapter.readFormat(buffer, ext)).toStrictEqual(format);
    });
  }
});
