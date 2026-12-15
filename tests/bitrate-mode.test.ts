import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";

const FIXTURE_DIR = join("tests", "test-files", "mp3", "bitrate-mode");

const BACKENDS = ["wasi", "emscripten"] as const;

async function readBitrateMode(
  filename: string,
  backend: (typeof BACKENDS)[number],
): Promise<string | undefined> {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  const buffer = new Uint8Array(await readFile(join(FIXTURE_DIR, filename)));
  const file = await taglib.open(buffer);
  try {
    const props = file.audioProperties();
    return props?.bitrateMode;
  } finally {
    file.dispose();
  }
}

const BITRATE_CASES: Array<[string, string | undefined]> = [
  ["cbr-lame.mp3", "CBR"],
  ["vbr-lame.mp3", "VBR"],
  ["abr-lame.mp3", "ABR"],
  ["vbri.mp3", "VBR"],
  ["no-xing.mp3", undefined],
];

for (const backend of BACKENDS) {
  for (const [filename, expected] of BITRATE_CASES) {
    it(`[${backend}] bitrateMode: ${filename} -> ${String(expected)}`, async () => {
      expect(await readBitrateMode(filename, backend)).toStrictEqual(expected);
    });
  }

  // Regression pin: kiss-snippet.mp3 lives at tests/test-files/mp3/ (one level up
  // from the bitrate-mode fixtures). Measured against the implementation.
  it(`[${backend}] bitrateMode: kiss-snippet.mp3 regression -> 'VBR'`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const buffer = new Uint8Array(
      await readFile(join("tests", "test-files", "mp3", "kiss-snippet.mp3")),
    );
    const file = await taglib.open(buffer);
    try {
      const props = file.audioProperties();
      expect(props?.bitrateMode).toStrictEqual("VBR");
    } finally {
      file.dispose();
    }
  });
}
