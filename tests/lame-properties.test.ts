/**
 * @fileoverview Xing/Info/VBRI + LAME extension audio properties across both
 * Wasm backends (taglib-iap2). Expected values come from the committed MP3
 * fixtures; the LAME field offsets follow the LAME tag spec.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { MpegAudioProperties } from "../src/index.ts";

const MP3 = join("tests", "test-files", "mp3", "kiss-snippet.mp3");
const INFO = join("tests", "test-files", "mp3", "chapters-id3.mp3");
const VBRI = join("tests", "test-files", "mp3", "bitrate-mode", "vbri.mp3");
const NO_HEADER = join(
  "tests",
  "test-files",
  "mp3",
  "bitrate-mode",
  "no-xing.mp3",
);
const FLAC = join("tests", "test-files", "flac", "kiss-snippet.flac");
const BACKENDS = ["wasi", "emscripten"] as const;

const KISS: MpegAudioProperties = {
  header: "xing",
  totalFrames: 101,
  totalBytes: 84867,
  tocPresent: true,
  vbrScale: 100,
  lame: {
    encoder: "LAME3.100",
    revision: 0,
    vbrMethod: 4,
    lowpassHz: 22100,
    encodingFlags: 3,
    athType: 5,
    bitrateKbps: 32,
    encoderDelay: 576,
    encoderPadding: 599,
    sourceSampleFrequency: 1,
    unwiseSettingUsed: false,
    stereoMode: 3,
    noiseShaping: 1,
    mp3Gain: 0,
    surroundInfo: 0,
    preset: 500,
    musicLength: 84867,
    musicCrc: 63188,
    headerCrc: 53447,
  },
};

const INFO_PROPS: MpegAudioProperties = {
  header: "info",
  totalFrames: 155,
  totalBytes: 32599,
  tocPresent: true,
  vbrScale: 0,
};

const VBRI_PROPS: MpegAudioProperties = {
  header: "vbri",
  totalFrames: 8506,
  totalBytes: 6478737,
  tocPresent: false,
};

async function mpegProps(
  backend: (typeof BACKENDS)[number],
  path: string,
): Promise<MpegAudioProperties | undefined> {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  const file = await taglib.open(new Uint8Array(await readFile(path)));
  try {
    return file.audioProperties()?.mpeg;
  } finally {
    file.dispose();
  }
}

for (const backend of BACKENDS) {
  it(`[${backend}] parses a Xing header with the LAME extension`, async () => {
    expect(await mpegProps(backend, MP3)).toStrictEqual(KISS);
  });

  it(`[${backend}] parses an Info header without a LAME extension`, async () => {
    expect(await mpegProps(backend, INFO)).toStrictEqual(INFO_PROPS);
  });

  it(`[${backend}] parses a VBRI header`, async () => {
    expect(await mpegProps(backend, VBRI)).toStrictEqual(VBRI_PROPS);
  });

  it(`[${backend}] omits mpeg for an MP3 without a VBR header`, async () => {
    expect(await mpegProps(backend, NO_HEADER)).toStrictEqual(undefined);
  });

  it(`[${backend}] omits mpeg for non-MPEG containers`, async () => {
    expect(await mpegProps(backend, FLAC)).toStrictEqual(undefined);
  });
}
