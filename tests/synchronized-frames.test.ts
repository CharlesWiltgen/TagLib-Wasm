/**
 * @fileoverview Typed ID3v2 synchronized lyrics (SYLT) and event timing codes
 * (ETCO) across both Wasm backends (taglib-qmec).
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { UnsupportedFormatError } from "../src/errors.ts";
import type {
  AudioFile,
  EventTimingCodes,
  SynchronizedLyrics,
} from "../src/index.ts";

// Compile-time: the public shapes (taglib-qmec).
const _sylt: SynchronizedLyrics = {
  language: "eng",
  lines: [{ timeMs: 0, text: "line" }],
};
const _etco: EventTimingCodes = { events: [{ timeMs: 0, type: "introStart" }] };
void _sylt;
void _etco;

const MP3 = join("tests", "test-files", "mp3", "kiss-snippet.mp3");
const FLAC = join("tests", "test-files", "flac", "kiss-snippet.flac");
const BACKENDS = ["wasi", "emscripten"] as const;

const SYNC: SynchronizedLyrics[] = [
  {
    language: "eng",
    description: "Karaoke",
    type: "lyrics",
    timestampFormat: "ms",
    lines: [
      { timeMs: 0, text: "First line" },
      { timeMs: 1500, text: "Second line ✨" },
    ],
  },
  {
    language: "fra",
    type: "chord",
    timestampFormat: "mpegFrames",
    lines: [{ timeMs: 25, text: "Cmaj7" }],
  },
];

const ETCO: EventTimingCodes = {
  timestampFormat: "ms",
  events: [
    { timeMs: 0, type: "introStart" },
    { timeMs: 1000, type: 0xe5 },
    { timeMs: 2000, type: "audioEnd" },
  ],
};

/** Open a buffer on one backend and read both synchronized frame kinds. */
async function readBack(
  backend: (typeof BACKENDS)[number],
  bytes: Uint8Array,
): Promise<{
  sylt: SynchronizedLyrics[];
  etco: EventTimingCodes | null;
}> {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  const file = await taglib.open(bytes);
  try {
    return {
      sylt: file.getSynchronizedLyrics(),
      etco: file.getEventTimingCodes(),
    };
  } finally {
    file.dispose();
  }
}

/** Apply a mutation to `source`, save, and return the resulting bytes. */
async function saveMutation(
  backend: (typeof BACKENDS)[number],
  source: Uint8Array,
  mutate: (file: AudioFile) => void,
): Promise<Uint8Array> {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  const file = await taglib.open(source);
  try {
    mutate(file);
    file.save();
    return file.getFileBuffer();
  } finally {
    file.dispose();
  }
}

for (const backend of BACKENDS) {
  it(`[${backend}] plain MP3 has no synchronized frames`, async () => {
    const { sylt, etco } = await readBack(
      backend,
      new Uint8Array(await readFile(MP3)),
    );
    expect(sylt).toStrictEqual([]);
    expect(etco).toStrictEqual(null);
  });

  it(`[${backend}] round-trips SYLT frames`, async () => {
    const bytes = await saveMutation(
      backend,
      new Uint8Array(await readFile(MP3)),
      (file) => file.setSynchronizedLyrics(SYNC),
    );
    const { sylt } = await readBack(backend, bytes);
    expect(sylt).toStrictEqual(SYNC);
  });

  it(`[${backend}] round-trips ETCO with custom event types`, async () => {
    const bytes = await saveMutation(
      backend,
      new Uint8Array(await readFile(MP3)),
      (file) => file.setEventTimingCodes(ETCO),
    );
    const { etco } = await readBack(backend, bytes);
    expect(etco).toStrictEqual(ETCO);
  });

  it(`[${backend}] clears synchronized frames`, async () => {
    const written = await saveMutation(
      backend,
      new Uint8Array(await readFile(MP3)),
      (file) => {
        file.setSynchronizedLyrics(SYNC);
        file.setEventTimingCodes(ETCO);
      },
    );
    const cleared = await saveMutation(backend, written, (file) => {
      file.setSynchronizedLyrics([]);
      file.setEventTimingCodes(null);
    });
    const { sylt, etco } = await readBack(backend, cleared);
    expect(sylt).toStrictEqual([]);
    expect(etco).toStrictEqual(null);
  });

  it(`[${backend}] rejects non-ID3v2 formats`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(new Uint8Array(await readFile(FLAC)));
    try {
      expect(() => file.getSynchronizedLyrics()).toThrow(
        UnsupportedFormatError,
      );
      expect(() => file.getEventTimingCodes()).toThrow(UnsupportedFormatError);
      expect(() => file.setSynchronizedLyrics([])).toThrow(
        UnsupportedFormatError,
      );
      expect(() => file.setEventTimingCodes(null)).toThrow(
        UnsupportedFormatError,
      );
    } finally {
      file.dispose();
    }
  });
}
