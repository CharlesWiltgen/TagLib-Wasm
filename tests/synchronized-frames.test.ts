/**
 * @fileoverview Typed ID3v2 synchronized lyrics (SYLT) and event timing codes
 * (ETCO) across both Wasm backends (taglib-qmec).
 */

import { withCode } from "./_assert-helpers.ts";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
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
        withCode("UNSUPPORTED_OPERATION"),
      );
      expect(() => file.getEventTimingCodes()).toThrow(
        withCode("UNSUPPORTED_OPERATION"),
      );
      expect(() => file.setSynchronizedLyrics([])).toThrow(
        withCode("UNSUPPORTED_OPERATION"),
      );
      expect(() => file.setEventTimingCodes(null)).toThrow(
        withCode("UNSUPPORTED_OPERATION"),
      );
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] reflects staged writes and clears on the same handle`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(new Uint8Array(await readFile(MP3)));
    try {
      file.setSynchronizedLyrics(SYNC);
      file.setEventTimingCodes(ETCO);
      expect(file.getSynchronizedLyrics()).toStrictEqual(SYNC);
      expect(file.getEventTimingCodes()).toStrictEqual(ETCO);

      file.setSynchronizedLyrics([]);
      file.setEventTimingCodes(null);
      expect(file.getSynchronizedLyrics()).toStrictEqual([]);
      expect(file.getEventTimingCodes()).toStrictEqual(null);
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] survives a long PropertyMap key in the same save`, async () => {
    const longKey = `TXXX:${"x".repeat(70)}`;
    const bytes = await saveMutation(
      backend,
      new Uint8Array(await readFile(MP3)),
      (file) => {
        file.setProperties({ [longKey]: ["value"] });
        file.setSynchronizedLyrics(SYNC);
        file.setEventTimingCodes(ETCO);
      },
    );
    const { sylt, etco } = await readBack(backend, bytes);
    expect(sylt).toStrictEqual(SYNC);
    expect(etco).toStrictEqual(ETCO);
  });

  it(`[${backend}] rounds and clamps fractional times identically`, async () => {
    const fractional: SynchronizedLyrics[] = [
      {
        language: "eng",
        type: "lyrics",
        timestampFormat: "ms",
        lines: [
          { timeMs: 1500.6, text: "rounded" },
          { timeMs: -5, text: "clamped" },
        ],
      },
    ];
    const fractionalEtco: EventTimingCodes = {
      timestampFormat: "ms",
      events: [
        { timeMs: 1000.4, type: "introStart" },
        { timeMs: -1, type: 0xe5 },
      ],
    };
    const bytes = await saveMutation(
      backend,
      new Uint8Array(await readFile(MP3)),
      (file) => {
        file.setSynchronizedLyrics(fractional);
        file.setEventTimingCodes(fractionalEtco);
      },
    );
    const { sylt, etco } = await readBack(backend, bytes);
    expect(sylt).toStrictEqual([
      {
        language: "eng",
        type: "lyrics",
        timestampFormat: "ms",
        lines: [
          { timeMs: 1501, text: "rounded" },
          { timeMs: 0, text: "clamped" },
        ],
      },
    ]);
    expect(etco).toStrictEqual({
      timestampFormat: "ms",
      events: [
        { timeMs: 1000, type: "introStart" },
        { timeMs: 0, type: 0xe5 },
      ],
    });
  });

  it(`[${backend}] carries frames through a partial-load save-as`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const dir = await mkdtemp(join(tmpdir(), "taglib-sylt-"));
    const out = join(dir, "out.mp3");
    const options =
      backend === "emscripten"
        ? { partial: true, maxHeaderSize: 4096, maxFooterSize: 1024 }
        : undefined;
    try {
      const file = await taglib.open(MP3, options);
      try {
        file.setSynchronizedLyrics(SYNC);
        file.setEventTimingCodes(ETCO);
        await file.saveToFile(out);
      } finally {
        file.dispose();
      }
      const { sylt, etco } = await readBack(
        backend,
        new Uint8Array(await readFile(out)),
      );
      expect(sylt).toStrictEqual(SYNC);
      expect(etco).toStrictEqual(ETCO);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it(`[${backend}] carries frames through a partial in-place save`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const dir = await mkdtemp(join(tmpdir(), "taglib-sylt-"));
    const out = join(dir, "out.mp3");
    const options =
      backend === "emscripten"
        ? { partial: true, maxHeaderSize: 4096, maxFooterSize: 1024 }
        : undefined;
    try {
      // A partial handle publishes only over its own source, so edit a copy
      // in place; WASI opens the path in full path mode (the baseline).
      await copyFile(MP3, out);
      const file = await taglib.open(out, options);
      try {
        file.setSynchronizedLyrics(SYNC);
        file.setEventTimingCodes(ETCO);
        await file.saveToFile();
      } finally {
        file.dispose();
      }
      const { sylt, etco } = await readBack(
        backend,
        new Uint8Array(await readFile(out)),
      );
      expect(sylt).toStrictEqual(SYNC);
      expect(etco).toStrictEqual(ETCO);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

// The SYLT language is three raw bytes, not text: an unset one is 00 00 00,
// and both backends write back any ASCII one (taglib-mfmy.28 review).
it("a SYLT frame with an unset language is written back unchanged on both backends", async () => {
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(new Uint8Array(await readFile(MP3)));
    let saved: Uint8Array;
    try {
      for (const language of ["\0\0\0", "en\0"]) {
        file.setId3v2Frames("SYLT", [
          Uint8Array.from([
            3,
            ...new TextEncoder().encode(language),
            2,
            1,
            0,
            ...new TextEncoder().encode("line"),
            0,
            0,
            0,
            0,
            10,
          ]),
        ]);
        const [read] = file.getSynchronizedLyrics();
        expect(read?.language, backend).toStrictEqual(language);
        file.setSynchronizedLyrics([
          { ...read, lines: [...read.lines, { timeMs: 20, text: "added" }] },
        ]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
        expect((await readBack(backend, saved)).sylt, backend).toStrictEqual([
          {
            ...read,
            lines: [
              { timeMs: 10, text: "line" },
              { timeMs: 20, text: "added" },
            ],
          },
        ]);
      }
    } finally {
      file.dispose();
    }
  }
});
