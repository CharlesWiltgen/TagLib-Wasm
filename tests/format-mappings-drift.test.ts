/**
 * @fileoverview Drift test for the documented per-format mappings.
 *
 * `PROPERTIES[...].mappings` and `FormatMappings` say where each property is
 * stored in each format (an ID3v2 frame, an MP4 atom, a Vorbis field, an APE
 * item, a RIFF INFO chunk). No code reads them to decide a write: TagLib's own
 * per-format tables do. They are documentation of TagLib's behavior, so this
 * test writes each property alone, through TagLib, and checks that it lands
 * exactly where the documentation says. A failure means the documentation
 * drifted from TagLib: correct the mapping.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { PROPERTIES } from "../src/constants/properties.ts";
import { FormatMappings } from "../src/constants/format-mappings.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
const latin1 = new TextDecoder("latin1");

type Id3v2Mapping = { frame: string; description?: string };
type Mappings = {
  id3v2?: Id3v2Mapping;
  mp4?: string;
  vorbis?: string;
  wav?: string;
  ape?: string;
};

/** Every documented mapping, by TagLib property key. */
function documentedMappings(): Array<{ key: string; mappings: Mappings }> {
  const entries: Array<{ key: string; mappings: Mappings }> = [];
  for (const meta of Object.values(PROPERTIES) as Array<{
    key: string;
    mappings?: Mappings;
  }>) {
    if (meta.mappings !== undefined) {
      entries.push({ key: meta.key, mappings: meta.mappings });
    }
  }
  for (const [name, formats] of Object.entries(FormatMappings)) {
    entries.push({
      key: name.toUpperCase(),
      mappings: {
        id3v2: { frame: formats.id3v2 },
        mp4: formats.mp4,
        vorbis: formats.vorbis,
        wav: formats.riff,
        ape: formats.ape,
      },
    });
  }
  return entries;
}

/** A value every field accepts: booleans take 1, the rest a small number. */
function probeValue(key: string): string {
  const meta = Object.values(PROPERTIES).find(
    (entry) => (entry as { key: string }).key === key,
  ) as { type?: string } | undefined;
  return meta?.type === "boolean" ? "1" : "7";
}

/**
 * An ID3v2 frame body's description: TXXX's, COMM's after its language, and
 * UFID's owner (UFID has no encoding byte).
 */
function frameDescription(id: string, data: Uint8Array): string {
  if (id === "UFID") {
    const end = data.indexOf(0);
    return latin1.decode(data.subarray(0, end < 0 ? data.length : end));
  }
  const encoding = data[0];
  const body = data.subarray(id === "COMM" || id === "USLT" ? 4 : 1);
  if (encoding === 1 || encoding === 2) {
    let end = 0;
    while (end + 1 < body.length && (body[end] !== 0 || body[end + 1] !== 0)) {
      end += 2;
    }
    const text = body.subarray(0, end);
    const le = encoding === 1 && text[0] === 0xff && text[1] === 0xfe;
    const decoder = new TextDecoder(
      le || encoding === 1 ? "utf-16le" : "utf-16be",
    );
    return decoder.decode(text).replace(/^﻿/, "");
  }
  const end = body.indexOf(0);
  const text = body.subarray(0, end < 0 ? body.length : end);
  return encoding === 3 ? new TextDecoder().decode(text) : latin1.decode(text);
}

/** A RIFF INFO chunk's value, or undefined. */
function riffInfoValue(wav: Uint8Array, id: string): string | undefined {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  for (let o = 12; o + 8 <= wav.length;) {
    const size = view.getUint32(o + 4, true);
    if (
      latin1.decode(wav.subarray(o, o + 4)) === "LIST" &&
      latin1.decode(wav.subarray(o + 8, o + 12)) === "INFO"
    ) {
      for (let p = o + 12; p + 8 <= o + 8 + size;) {
        const subSize = view.getUint32(p + 4, true);
        if (latin1.decode(wav.subarray(p, p + 4)) === id) {
          return latin1
            .decode(wav.subarray(p + 8, p + 8 + subSize))
            .replace(/\0+$/, "");
        }
        p += 8 + subSize + (subSize % 2);
      }
    }
    o += 8 + size + (size % 2);
  }
  return undefined;
}

/** Whether \`bytes\` hold \`name\` + \`separator\` + \`value\`, name compared without case. */
function holdsField(
  bytes: Uint8Array,
  name: string,
  separator: string,
  value: string,
): boolean {
  return latin1
    .decode(bytes)
    .toUpperCase()
    .includes(`${name.toUpperCase()}${separator}${value.toUpperCase()}`);
}

const fixtures: Record<string, Promise<Uint8Array>> = {};
const fixture = (path: string) =>
  (fixtures[path] ??= readFile(path).then((b) => new Uint8Array(b)));

/** Write \`key\` alone on a fresh handle; return the live file and its saved bytes. */
async function writeAlone(
  backend: Backend,
  path: string,
  key: string,
  value: string,
) {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  const file = await taglib.open((await fixture(path)).slice());
  file.setProperties({ [key]: [value] });
  expect(file.save(), `${backend}: save after writing ${key}`).toBe(true);
  return { file, saved: file.getFileBuffer() };
}

const APE_FIXTURE = "lib/taglib/tests/data/mac-399.ape";

/**
 * Documented mappings TagLib-Wasm does not write yet, each with its issue. The
 * documentation states the intended field; when a fix lands, the entry turns
 * the test red and must be deleted here.
 */
const KNOWN_ID3V2_GAPS = [
  // TagLib writes TXXX:DISCTOTAL; slice 2f folds totals into TPOS.
  "DISCTOTAL -> TPOS",
  // TagLib writes TXXX:ITUNNORM / TXXX:ITUNSMPB (taglib-rcl9).
  "ITUNNORM -> TXXX:iTunNORM",
  "ITUNSMPB -> TXXX:iTunSMPB",
];

describe("documented format mappings match where TagLib writes", () => {
  const entries = documentedMappings();

  for (const backend of BACKENDS) {
    it(`[${backend}] ID3v2 frames`, async () => {
      const misses: string[] = [];
      for (const { key, mappings } of entries) {
        if (mappings.id3v2 === undefined) continue;
        const { frame, description } = mappings.id3v2;
        const { file } = await writeAlone(
          backend,
          FIXTURE_PATH.mp3,
          key,
          probeValue(key),
        );
        const frames = file.getId3v2Frames(frame);
        file.dispose();
        const hit = frames.some(
          (f) =>
            description === undefined ||
            frameDescription(frame, f.data) === description,
        );
        if (!hit)
          misses.push(
            `${key} -> ${frame}${description ? `:${description}` : ""}`,
          );
      }
      expect(
        misses,
        `${backend}: mappings TagLib does not write`,
      ).toStrictEqual(KNOWN_ID3V2_GAPS);
    });

    it(`[${backend}] MP4 atoms`, async () => {
      const misses: string[] = [];
      for (const { key, mappings } of entries) {
        if (mappings.mp4 === undefined || key === "ITUNESADVISORY") continue;
        const { file } = await writeAlone(
          backend,
          FIXTURE_PATH.m4a,
          key,
          probeValue(key),
        );
        const value = file.getMP4Item(mappings.mp4);
        file.dispose();
        if (value === undefined || value === "")
          misses.push(`${key} -> ${mappings.mp4}`);
      }
      expect(
        misses,
        `${backend}: mappings TagLib does not write`,
      ).toStrictEqual([]);
    });

    it(`[${backend}] Vorbis fields`, async () => {
      const misses: string[] = [];
      for (const { key, mappings } of entries) {
        if (mappings.vorbis === undefined) continue;
        const value = probeValue(key);
        const { file, saved } = await writeAlone(
          backend,
          FIXTURE_PATH.flac,
          key,
          value,
        );
        file.dispose();
        if (!holdsField(saved, mappings.vorbis, "=", value)) {
          misses.push(`${key} -> ${mappings.vorbis}`);
        }
      }
      expect(
        misses,
        `${backend}: mappings TagLib does not write`,
      ).toStrictEqual([]);
    });

    it(`[${backend}] RIFF INFO chunks`, async () => {
      const misses: string[] = [];
      for (const { key, mappings } of entries) {
        if (mappings.wav === undefined) continue;
        const value = probeValue(key);
        const { file, saved } = await writeAlone(
          backend,
          FIXTURE_PATH.wav,
          key,
          value,
        );
        file.dispose();
        if (riffInfoValue(saved, mappings.wav) !== value) {
          misses.push(`${key} -> ${mappings.wav}`);
        }
      }
      expect(
        misses,
        `${backend}: mappings TagLib does not write`,
      ).toStrictEqual([]);
    });

    it(`[${backend}] APE items`, async () => {
      const misses: string[] = [];
      for (const { key, mappings } of entries) {
        if (mappings.ape === undefined) continue;
        const value = probeValue(key);
        const { file, saved } = await writeAlone(
          backend,
          APE_FIXTURE,
          key,
          value,
        );
        file.dispose();
        if (!holdsField(saved, mappings.ape, "\0", value)) {
          misses.push(`${key} -> ${mappings.ape}`);
        }
      }
      expect(
        misses,
        `${backend}: mappings TagLib does not write`,
      ).toStrictEqual([]);
    });
  }
});
