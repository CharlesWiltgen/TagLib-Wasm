/**
 * taglib-rcz: `isEncrypted` must not be gated on a hardcoded MP4/ASF container
 * list. The C++ sides emit the flag for whichever formats carry it, so the TS
 * adapter passes a reported value through for any container — a format the C++
 * populates later must not be silently dropped here. MP4/ASF keep defaulting
 * to `false` when the parse did not set the flag, because the typed surface
 * promises those two formats the field.
 *
 * Both backends share this mapping, which is pure TS and needs no Wasm module.
 */

import { describe, expect, it } from "vite-plus/test";
import { getAudioProperties } from "../src/runtime/wasi-adapter/audio-properties.ts";
import type { AudioProperties } from "../src/types.ts";

function mapping(
  containerFormat: string,
  encrypted: boolean | undefined,
): AudioProperties | null {
  return getAudioProperties({
    length: 1,
    lengthMs: 1000,
    bitrate: 128,
    sampleRate: 44100,
    channels: 2,
    bitsPerSample: 16,
    codec: "MP3",
    containerFormat,
    isLossless: false,
    ...(encrypted !== undefined ? { isEncrypted: encrypted } : {}),
  });
}

/** The field as a consumer sees it: `undefined` when the key is absent. */
function visible(props: AudioProperties | null): boolean | undefined {
  return props && "isEncrypted" in props ? props.isEncrypted : undefined;
}

const scenarios: Array<{
  name: string;
  containerFormat: string;
  snapshot: boolean | undefined;
  expected: boolean | undefined;
}> = [
  {
    name: "MP4 with the flag set",
    containerFormat: "MP4",
    snapshot: true,
    expected: true,
  },
  {
    name: "MP4 without the flag defaults to false",
    containerFormat: "MP4",
    snapshot: undefined,
    expected: false,
  },
  {
    name: "ASF without the flag defaults to false",
    containerFormat: "ASF",
    snapshot: undefined,
    expected: false,
  },
  {
    name: "WAV reporting the flag is passed through (no container gate)",
    containerFormat: "WAV",
    snapshot: true,
    expected: true,
  },
  {
    name: "WAV without the flag stays absent (never fabricated as false)",
    containerFormat: "WAV",
    snapshot: undefined,
    expected: undefined,
  },
  {
    name: "WAV with an explicit false is dropped (omitted)",
    containerFormat: "WAV",
    snapshot: false,
    expected: undefined,
  },
];

describe("isEncrypted mapping (taglib-rcz)", () => {
  for (const scenario of scenarios) {
    it(scenario.name, () => {
      expect(
        visible(mapping(scenario.containerFormat, scenario.snapshot)),
      ).toStrictEqual(scenario.expected);
    });
  }
});
