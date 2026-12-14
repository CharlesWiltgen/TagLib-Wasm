/**
 * @fileoverview Cross-backend integration tests for BWF `bext` + iXML on WAV
 * and FLAC. Fixtures: tests/test-files/{wav,flac}/bext-ixml.* (regenerate with
 * tests/test-files/_gen/make-bwf-fixtures.sh --regen).
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { expectThrows } from "./_assert-helpers.ts";
import { TagLib } from "../src/taglib.ts";
import { UnsupportedFormatError } from "../src/errors.ts";
import type { BroadcastAudioExtension } from "../src/index.ts";

const FILES = {
  wav: join("tests", "test-files", "wav", "bext-ixml.wav"),
  flac: join("tests", "test-files", "flac", "bext-ixml.flac"),
  plainWav: join("tests", "test-files", "wav", "kiss-snippet.wav"),
  plainFlac: join("tests", "test-files", "flac", "kiss-snippet.flac"),
  mp3: join("tests", "test-files", "mp3", "kiss-snippet.mp3"),
} as const;
const BACKENDS = ["wasi", "emscripten"] as const;

const SAMPLE_BEXT: BroadcastAudioExtension = {
  description: "Round trip",
  originator: "test",
  originatorReference: "RT-1",
  originationDate: "2026-05-12",
  originationTime: "09:00:00",
  timeReferenceSamples: 123456n,
  version: 2,
  umid: "ab".repeat(64),
  loudnessValueDb: -16.5,
  loudnessRangeDb: 8.25,
  maxTruePeakLevelDbtp: -1.5,
  maxMomentaryLoudnessDb: -14,
  maxShortTermLoudnessDb: -15,
  codingHistory: "A=PCM,F=44100\r\n",
};

async function open(backend: (typeof BACKENDS)[number], path: string) {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  return taglib.open(new Uint8Array(await readFile(path)));
}

async function reopened(
  backend: (typeof BACKENDS)[number],
  path: string,
  mutate: (f: Awaited<ReturnType<typeof open>>) => void,
) {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  const f = await taglib.open(new Uint8Array(await readFile(path)));
  let out: Uint8Array;
  try {
    mutate(f);
    f.save();
    out = f.getFileBuffer();
  } finally {
    f.dispose();
  }
  return taglib.open(out);
}

const plainOf = (fmt: "wav" | "flac") =>
  fmt === "wav" ? FILES.plainWav : FILES.plainFlac;

const decLatin1 = new TextDecoder("latin1");

/** Ids of the top-level chunks in a RIFF/WAVE image. */
function riffChunkIds(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ids: string[] = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    ids.push(decLatin1.decode(bytes.subarray(at, at + 4)));
    const size = view.getUint32(at + 4, true);
    at += 8 + size + (size % 2);
  }
  return ids;
}

/** Whether a FLAC image still carries the APPLICATION/riff/iXML block. */
function flacHasIxmlBlock(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || decLatin1.decode(bytes.subarray(0, 4)) !== "fLaC")
    return false;
  let at = 4;
  while (at + 4 <= bytes.length) {
    const header = bytes[at];
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length = (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const payload = bytes.subarray(at + 4, at + 4 + length);
    if (
      type === 2 &&
      payload.length >= 8 &&
      decLatin1.decode(payload.subarray(0, 4)) === "riff" &&
      decLatin1.decode(payload.subarray(4, 8)) === "iXML"
    ) {
      return true;
    }
    at += 4 + length;
    if (isLast) break;
  }
  return false;
}

for (const backend of BACKENDS) {
  for (const fmt of ["wav", "flac"] as const) {
    const F = fmt.toUpperCase();

    it(`[${backend}] ${F}: reads bext + iXML from a fixture`, async () => {
      const f = await open(backend, FILES[fmt]);
      try {
        const b = f.getBext()!;
        expect(b.description).toStrictEqual("Test BWF");
        expect(b.version).toStrictEqual(2);
        expect(b.loudnessValueDb).toStrictEqual(-14);
        expect(typeof f.getIxml()).toStrictEqual("string");
        expect((f.getIxml() ?? "").includes("IXML_VERSION")).toStrictEqual(
          true,
        );
        expect((f.getBextData()?.length ?? 0) >= 602).toStrictEqual(true);
      } finally {
        f.dispose();
      }
    });

    it(`[${backend}] ${F}: setBext round-trips through save`, async () => {
      const f = await reopened(backend, plainOf(fmt), (x) =>
        x.setBext(SAMPLE_BEXT),
      );
      try {
        expect(f.getBext()).toStrictEqual(SAMPLE_BEXT);
      } finally {
        f.dispose();
      }
    });

    it(`[${backend}] ${F}: setBextData(null) removes the chunk`, async () => {
      const f = await reopened(backend, FILES[fmt], (x) => x.setBextData(null));
      try {
        expect(f.getBextData()).toStrictEqual(undefined);
        expect(f.getBext()).toStrictEqual(undefined);
      } finally {
        f.dispose();
      }
    });

    it(`[${backend}] ${F}: setBextData(empty) removes the chunk`, async () => {
      const f = await reopened(backend, FILES[fmt], (x) =>
        x.setBextData(new Uint8Array(0)),
      );
      try {
        expect(f.getBextData()).toStrictEqual(undefined);
        expect(f.getBext()).toStrictEqual(undefined);
      } finally {
        f.dispose();
      }
    });

    it(`[${backend}] ${F}: setIxml(null) removes the chunk`, async () => {
      const f = await reopened(backend, FILES[fmt], (x) => x.setIxml(null));
      try {
        expect(f.getIxml()).toStrictEqual(undefined);
      } finally {
        f.dispose();
      }
    });

    it(`[${backend}] ${F}: setBextData/setIxml read back before and after save`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const bext = new Uint8Array(602).fill(7);
      const xml = "<BWFXML><TEST>live</TEST></BWFXML>";
      const f = await taglib.open(new Uint8Array(await readFile(plainOf(fmt))));
      let saved: Uint8Array;
      try {
        f.setIxml(xml);
        expect(f.getIxml(), "live iXML before save").toStrictEqual(xml);
        f.setBextData(bext);
        expect(f.getBextData(), "live bext before save").toStrictEqual(bext);
        expect(f.save()).toStrictEqual(true);
        expect(f.getIxml(), "iXML after save").toStrictEqual(xml);
        expect(f.getBextData(), "bext after save").toStrictEqual(bext);
        saved = f.getFileBuffer();
      } finally {
        f.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(reopened.getIxml(), "iXML after reopen").toStrictEqual(xml);
        expect(reopened.getBextData(), "bext after reopen").toStrictEqual(bext);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] ${F}: a plain file has no bext/iXML`, async () => {
      const f = await open(backend, plainOf(fmt));
      try {
        expect(f.getBext()).toStrictEqual(undefined);
        expect(f.getBextData()).toStrictEqual(undefined);
        expect(f.getIxml()).toStrictEqual(undefined);
      } finally {
        f.dispose();
      }
    });

    it(`[${backend}] ${F}: write→read→write yields identical bextData`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const f1 = await taglib.open(
        new Uint8Array(await readFile(plainOf(fmt))),
      );
      f1.setBext(SAMPLE_BEXT);
      f1.save();
      const buf1 = f1.getFileBuffer();
      f1.dispose();
      const f2 = await taglib.open(buf1);
      const data2 = f2.getBextData()!;
      f2.setBextData(data2);
      f2.save();
      const buf2 = f2.getFileBuffer();
      f2.dispose();
      const f3 = await taglib.open(buf2);
      try {
        expect(f3.getBextData()).toStrictEqual(data2);
      } finally {
        f3.dispose();
      }
    });

    it(`[${backend}] ${F}: reading bext does not leak into properties()`, async () => {
      const f = await open(backend, FILES[fmt]);
      try {
        const props = f.properties();
        expect("bextData" in props).toStrictEqual(false);
        expect("ixml" in props).toStrictEqual(false);
        expect("BEXTDATA" in props).toStrictEqual(false);
        expect("IXML" in props).toStrictEqual(false);
      } finally {
        f.dispose();
      }
    });
  }

  it(`[${backend}] setBext/setBextData/setIxml throw on MP3`, async () => {
    const f = await open(backend, FILES.mp3);
    try {
      expectThrows(() => f.setBext(SAMPLE_BEXT), UnsupportedFormatError);
      expectThrows(
        () => f.setBextData(new Uint8Array(602)),
        UnsupportedFormatError,
      );
      expectThrows(() => f.setIxml("<x/>"), UnsupportedFormatError);
    } finally {
      f.dispose();
    }
  });
}

for (const fmt of ["wav", "flac"] as const) {
  const F = fmt.toUpperCase();
  it(`${F}: setIxml("") clears the chunk identically on both backends`, async () => {
    const outcomes = {} as Record<
      (typeof BACKENDS)[number],
      { readback: string | undefined; hasIxml: boolean; saved: Uint8Array }
    >;
    for (const backend of BACKENDS) {
      const f = await open(backend, FILES[fmt]);
      try {
        expect(f.getIxml(), "fixture has iXML").toBeDefined();
        f.setIxml("");
        expect(
          f.getIxml(),
          `${backend}: the clear is visible before save`,
        ).toStrictEqual(undefined);
        expect(f.save()).toStrictEqual(true);
        const saved = f.getFileBuffer();
        outcomes[backend] = {
          readback: f.getIxml(),
          hasIxml:
            fmt === "wav"
              ? riffChunkIds(saved).includes("iXML")
              : flacHasIxmlBlock(saved),
          saved,
        };
      } finally {
        f.dispose();
      }
    }
    expect(outcomes.wasi.readback).toStrictEqual(outcomes.emscripten.readback);
    expect(outcomes.wasi.hasIxml, "the iXML chunk is gone").toStrictEqual(
      false,
    );
    expect(outcomes.emscripten.hasIxml).toStrictEqual(outcomes.wasi.hasIxml);
    expect(outcomes.wasi.saved).toStrictEqual(outcomes.emscripten.saved);
  });
}
