/**
 * Thin-7: every native MPEG header version maps explicitly: MPEG-1, MPEG-2,
 * MPEG-2.5, and MPEG-4 ADTS. Previously every version other than Version1
 * collapsed to 2.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

/**
 * Four MPEG-2.5 Layer III frames: 80 kbps, 11025 Hz, stereo, no CRC.
 * Frame length = 576 samples * 80 kbps * 125 / 11025 Hz = 522 bytes.
 */
function mpeg25Fixture(): Uint8Array {
  const frameLength = 522;
  const frame = new Uint8Array(frameLength);
  frame[0] = 0xff;
  frame[1] = 0xe3; // sync 111, version 00 (2.5), layer 01 (III), no CRC
  frame[2] = 0x90; // bitrate index 9 (80 kbps), sample-rate index 0 (11025)
  frame[3] = 0x00; // stereo, no padding/extension
  const out = new Uint8Array(frameLength * 4);
  for (let i = 0; i < 4; i++) out.set(frame, i * frameLength);
  return out;
}

describe("MPEG version mapping", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] maps MPEG-1/2/2.5 and ADTS explicitly`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });

      const mp3 = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      try {
        expect(mp3.audioProperties()?.mpegVersion).toStrictEqual(1);
      } finally {
        mp3.dispose();
      }

      const mpeg2 = await tl.open(
        new Uint8Array(
          await readFile(join("lib", "taglib", "tests", "data", "mpeg2.mp3")),
        ),
      );
      try {
        expect(mpeg2.audioProperties()?.mpegVersion).toStrictEqual(2);
      } finally {
        mpeg2.dispose();
      }

      const mpeg25 = await tl.open(mpeg25Fixture());
      try {
        expect(mpeg25.getFormat()).toStrictEqual("MP3");
        expect(mpeg25.audioProperties()?.mpegVersion).toStrictEqual(2.5);
      } finally {
        mpeg25.dispose();
      }

      const adts = await tl.open(
        new Uint8Array(
          await readFile(join("tests", "test-files", "aac", "empty1s.aac")),
        ),
      );
      try {
        expect(adts.getFormat()).toStrictEqual("AAC");
        const props = adts.audioProperties();
        expect(props?.mpegVersion).toStrictEqual(4);
        expect(props?.mpegLayer).toStrictEqual(0);
      } finally {
        adts.dispose();
      }
    });
  }
});
