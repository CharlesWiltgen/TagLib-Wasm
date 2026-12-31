/**
 * Damaged files (taglib-07w2.5): each sample file is cut short, or some of its bytes are
 * changed, in the same way on every run. Opening one gives a file or `INVALID_FORMAT`; an
 * edit takes effect or is refused; the audio that the damage left is still there; and both
 * backends agree on all of it.
 */
import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { isTagLibError, TagLib } from "../src/index.ts";
import { applyTags, clearTags } from "../src/simple.ts";

/**
 * Each file, how many pieces of it are audio (`audioPieces()`), and what becomes of its
 * damaged copies: a change that opens or saves fewer of them must show.
 */
const FILES = [
  ["aiff/kiss-snippet.aiff", 59, { saved: 48, notOpened: 0, notSaved: 0 }],
  ["flac/kiss-snippet.flac", 59, { saved: 45, notOpened: 0, notSaved: 3 }],
  ["matroska/kiss-snippet.mka", 22, { saved: 27, notOpened: 21, notSaved: 0 }],
  ["mod/mod-id3-title.mod", 21, { saved: 48, notOpened: 0, notSaved: 0 }],
  ["mp3/kiss-snippet.mp3", 59, { saved: 47, notOpened: 0, notSaved: 1 }],
  ["mp4/kiss-snippet.m4a", 60, { saved: 28, notOpened: 20, notSaved: 0 }],
  ["oga/kiss-snippet-flac.oga", 51, { saved: 42, notOpened: 5, notSaved: 1 }],
  // Not saved: a page with text lacks bytes, and seems to go on with the next page of audio.
  ["ogg/kiss-snippet.ogg", 60, { saved: 40, notOpened: 3, notSaved: 5 }],
  ["opus/kiss-snippet.opus", 60, { saved: 45, notOpened: 2, notSaved: 1 }],
  ["speex/kiss-snippet.spx", 59, { saved: 45, notOpened: 1, notSaved: 2 }],
  // taglib-xvtf: the save of seed 11 overwrites "TTA1". Once it is refused: 46 and 2.
  ["tta/kiss-snippet.tta", 59, { saved: 47, notOpened: 0, notSaved: 1 }],
  ["wav/kiss-snippet.wav", 58, { saved: 48, notOpened: 0, notSaved: 0 }],
  ["wma/kiss-snippet.wma", 52, { saved: 42, notOpened: 6, notSaved: 0 }],
  ["wv/kiss-snippet.wv", 60, { saved: 48, notOpened: 0, notSaved: 0 }],
] as const;
/** Audio that repeats itself or is all zeros, so that a missing piece would go unseen. */
const SILENT: Record<string, { from: number; to: number } | undefined> = {
  ".aiff": { from: 54, to: 17_690 },
  ".mod": { from: 2108, to: 3132 },
};
const SEEDS = Number(process.env.DAMAGE_SEEDS ?? 40);
const FIRST_SEED = Number(process.env.DAMAGE_FIRST ?? 0);
const isDefault = SEEDS === 40 && FIRST_SEED === 0;
const CUTS = [1, 5, 10, 25, 50, 75, 90, 99];
const SAMPLE = 48;
const EDIT = { title: "New", album: "x".repeat(300) };

type Damage = { how: string; bytes: Uint8Array };

function randomOf(seed: number): (below: number) => number {
  let state = Math.imul(seed + 1, 0x9e3779b1) >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/** Changes that hit the parts that hold sizes and tags: mostly the start and the end. */
function damaged(whole: Uint8Array, seed: number): Damage {
  const random = randomOf(seed);
  const bytes = whole.slice();
  const region = Math.min(bytes.length, [512, 4096, bytes.length][random(3)]);
  const at =
    random(4) === 0
      ? bytes.length - 1 - random(Math.min(region, 1024))
      : random(region);
  const kind = random(4);
  if (kind === 0) {
    bytes[at] ^= 1 << random(8);
    return { how: `seed ${seed}: one bit at ${at}`, bytes };
  }
  if (kind === 1) {
    const length = 1 + random(64);
    bytes.fill(random(2) * 255, at, at + length);
    return { how: `seed ${seed}: ${length} bytes filled at ${at}`, bytes };
  }
  if (kind === 2) {
    for (let i = at; i < at + 4; i++) bytes[i] = random(256);
    return { how: `seed ${seed}: 4 random bytes at ${at}`, bytes };
  }
  const length = 1 + random(64);
  const without = Buffer.concat([
    bytes.subarray(0, at),
    bytes.subarray(at + length),
  ]);
  return {
    how: `seed ${seed}: ${length} bytes missing at ${at}`,
    bytes: new Uint8Array(without),
  };
}

/**
 * Where pieces of the audio start, its very last one included: found once in the file, and
 * left by an edit and by `clearTags()`.
 */
async function audioPieces(whole: Buffer) {
  const saves = [
    Buffer.from(await clearTags(whole)),
    Buffer.from((await applyTags(whole, EDIT)).bytes),
  ];
  const isAudio = (at: number) => {
    const piece = whole.subarray(at, at + SAMPLE);
    return (
      saves.every((saved) => saved.includes(piece)) &&
      whole.indexOf(piece) === whole.lastIndexOf(piece)
    );
  };
  let last = whole.length - SAMPLE;
  while (last > 0 && !isAudio(last)) last--;
  const starts = Array.from({ length: 60 }, (_, i) =>
    Math.floor((i * (whole.length - SAMPLE)) / 60),
  ).filter(isAudio);
  return { starts: [...starts, last], isAudio };
}

const codeOf = (error: unknown) =>
  isTagLibError(error) ? error.code : `not ours: ${String(error)}`;

async function outcome(taglib: TagLib, name: string, bytes: Uint8Array) {
  let file;
  try {
    file = await taglib.open({ name, data: bytes.slice() });
  } catch (error) {
    return { open: codeOf(error) };
  }
  try {
    let read;
    try {
      read = file.properties();
      file.setProperties(EDIT);
      file.save();
    } catch (error) {
      return { open: "yes", read, save: codeOf(error) };
    }
    return { open: "yes", read, save: "yes", saved: file.getFileBuffer() };
  } finally {
    file.dispose();
  }
}

async function titleOf(taglib: TagLib, name: string, bytes: Uint8Array) {
  try {
    using file = await taglib.open({ name, data: bytes.slice() });
    return file.tag().title;
  } catch (error) {
    return codeOf(error);
  }
}

describe("a damaged file", () => {
  let wasi: TagLib;
  let emscripten: TagLib;
  beforeAll(async () => {
    wasi = await TagLib.initialize({ forceWasmType: "wasi" });
    emscripten = await TagLib.initialize({ forceWasmType: "emscripten" });
  });

  for (const [path, audio, outcomes] of FILES) {
    const name = path.slice(path.indexOf("/") + 1);
    it(`${name}: opens or is refused, and an edit keeps the audio`, async () => {
      let whole = await readFile(`tests/test-files/${path}`);
      if (name.endsWith(".tta")) {
        // An APEv2 tag stands behind its audio, where TagLib looks for none.
        whole = whole.subarray(0, whole.indexOf("APETAGEX"));
      }
      const silent = SILENT[name.slice(name.lastIndexOf("."))];
      if (silent !== undefined) {
        const random = randomOf(0);
        for (let i = silent.from; i < silent.to; i++) whole[i] = random(256);
      }
      const { starts, isAudio } = await audioPieces(whole);
      const pieces = starts.map((at) => whole.subarray(at, at + SAMPLE));
      expect(pieces.length).toStrictEqual(audio + 1);
      const damages = [
        ...CUTS.map((percent) => ({
          how: `cut at ${percent}%`,
          bytes: new Uint8Array(
            whole.subarray(0, Math.ceil((whole.length * percent) / 100)),
          ),
        })),
        ...Array.from({ length: SEEDS }, (_, i) =>
          damaged(new Uint8Array(whole), FIRST_SEED + i),
        ),
      ];
      const faults: string[] = [];
      const counts = { saved: 0, notOpened: 0, notSaved: 0 };
      for (const { how, bytes } of damages) {
        const a = await outcome(wasi, name, bytes);
        const b = await outcome(emscripten, name, bytes);
        if (
          JSON.stringify([a.open, a.read, a.save]) !==
            JSON.stringify([b.open, b.read, b.save]) ||
          Buffer.compare(
            a.saved ?? new Uint8Array(),
            b.saved ?? new Uint8Array(),
          ) !== 0
        ) {
          faults.push(
            `${how}: the backends differ: ${a.open} ${a.save} and ${b.open} ${b.save}`,
          );
        }
        if (!["yes", "INVALID_FORMAT"].includes(a.open))
          faults.push(`${how}: open gives ${a.open}`);
        if (
          a.save !== undefined &&
          !["yes", "SAVE_REFUSED", "SAVE_FAILED"].includes(a.save)
        )
          faults.push(`${how}: save gives ${a.save}`);
        if (a.open !== "yes") counts.notOpened++;
        else if (a.saved === undefined) counts.notSaved++;
        else counts.saved++;
        if (a.saved === undefined) continue;
        const saved = Buffer.from(a.saved);
        const left = Buffer.from(bytes);
        const lost = [
          ...pieces.filter((piece) => left.includes(piece)),
          ...(how.startsWith("cut") && isAudio(bytes.length - SAMPLE)
            ? [left.subarray(-SAMPLE)]
            : []),
        ].filter((piece) => !saved.includes(piece)).length;
        if (lost > 0) faults.push(`${how}: ${lost} pieces of audio are gone`);
        const title = await titleOf(wasi, name, a.saved);
        if (title !== "New") faults.push(`${how}: the title reads ${title}`);
      }
      expect(faults).toStrictEqual([]);
      if (isDefault) expect(counts).toStrictEqual(outcomes);
    });
  }
});
