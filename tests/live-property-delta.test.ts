/**
 * Physical-record property deltas (live-handle cleanup item 4):
 *
 * - ID3v2 TIPL/TMCL edits touch role/value pairs in place, never a
 *   properties() rebuild (unrecognised roles, duplicates, raw TIPL
 *   UnknownFrames and TXXX alternates all survive).
 * - Matroska edits matching SimpleTags in place, preserving language,
 *   default-language flag, target level and UIDs.
 * - MP4 advisory mutation has one owner: an unrelated property write or an
 *   empty setProperties must never delete a third-party ITUNESADVISORY atom.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const enc = new TextEncoder();
const decLatin1 = new TextDecoder("latin1");
const decUtf8 = new TextDecoder("utf-8");
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];

// --- byte helpers -----------------------------------------------------------

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function containsBytes(hay: Uint8Array, needle: Uint8Array): boolean {
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let hit = true;
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) {
        hit = false;
        break;
      }
    }
    if (hit) return true;
  }
  return false;
}

function containsText(bytes: Uint8Array, text: string): boolean {
  return containsBytes(bytes, enc.encode(text));
}

function synchsafe(value: number): Uint8Array {
  return new Uint8Array([
    (value >> 21) & 0x7f,
    (value >> 14) & 0x7f,
    (value >> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function frame(id: string, body: Uint8Array): Uint8Array {
  return cat(enc.encode(id), synchsafe(body.length), new Uint8Array(2), body);
}

function textFrame(id: string, value: string): Uint8Array {
  return fieldsFrame(id, [value]);
}

/** A text-identification frame body: UTF-8 encoding + null-delimited fields. */
function fieldsFrame(id: string, fields: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([3])];
  fields.forEach((field, index) => {
    if (index > 0) parts.push(new Uint8Array([0]));
    parts.push(enc.encode(field));
  });
  return frame(id, cat(...parts));
}

function id3v2Tag(frames: Uint8Array[]): Uint8Array {
  const body = cat(...frames);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, 0]),
    synchsafe(body.length),
    body,
  );
}

/** The MP3 fixture's audio alone, reseeded with the given ID3v2 frames. */
async function mp3With(frames: Uint8Array[]): Promise<Uint8Array> {
  const plain = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const tagSize =
    (plain[6] << 21) | (plain[7] << 14) | (plain[8] << 7) | plain[9];
  let audio = plain.subarray(10 + tagSize);
  if (
    decLatin1.decode(audio.subarray(audio.length - 128, audio.length - 125)) ===
    "TAG"
  ) {
    audio = audio.subarray(0, audio.length - 128);
  }
  return cat(id3v2Tag(frames), audio);
}

/** Decode a rendered TextIdentificationFrame body (ASCII/UTF-8 fields). */
function frameFields(data: Uint8Array): string[] {
  const encoding = data[0];
  if (encoding !== 0 && encoding !== 3) {
    throw new Error(`unexpected text encoding: ${encoding}`);
  }
  const body = data.subarray(1);
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === 0) {
      fields.push(decUtf8.decode(body.subarray(start, i)));
      start = i + 1;
    }
  }
  fields.push(decUtf8.decode(body.subarray(start)));
  return fields;
}

function pairs(fields: readonly string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out.push([fields[i], fields[i + 1]]);
  }
  return out;
}

function frameBodies(file: AudioFile, id: string): Uint8Array[] {
  return file.getId3v2Frames(id).map((entry) => entry.data);
}

// --- ID3v2 TIPL/TMCL --------------------------------------------------------

describe("ID3v2 TIPL/TMCL pair edits", () => {
  it.fails("leaves an unprojectable TIPL frame untouched and writes a new valid frame [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      textFrame("TIT2", "Song"),
      fieldsFrame("TIPL", ["PRODUCER", "Alice", "UNKNOWN_ROLE", "Mystery"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ ARRANGER: ["Carol"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const frames = frameBodies(reopened, "TIPL");
        expect(frames, `${backend}: original plus new TIPL frame`).toHaveLength(
          2,
        );
        const rendered = frames.map((body) => pairs(frameFields(body)));
        expect(
          rendered,
          `${backend}: unprojectable frame preserved, new pair in its own frame`,
        ).toStrictEqual([
          [
            ["PRODUCER", "Alice"],
            ["UNKNOWN_ROLE", "Mystery"],
          ],
          [["ARRANGER", "Carol"]],
        ]);
        expect(
          reopened.getProperty("ARRANGER"),
          `${backend}: ARRANGER reads back`,
        ).toStrictEqual(["Carol"]);
        expect(containsText(saved, "Alice")).toBe(true);
        expect(containsText(saved, "Mystery")).toBe(true);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("creates a separate valid TIPL frame when the existing one has an odd field count [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      fieldsFrame("TIPL", ["PRODUCER", "Alice", "ENGINEER"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ ARRANGER: ["Carol"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const frames = frameBodies(reopened, "TIPL");
        expect(
          frames,
          `${backend}: original odd frame plus new frame`,
        ).toHaveLength(2);
        expect(
          frameFields(frames[0]),
          `${backend}: odd frame preserved verbatim`,
        ).toStrictEqual(["PRODUCER", "Alice", "ENGINEER"]);
        expect(
          pairs(frameFields(frames[1])),
          `${backend}: valid ARRANGER frame`,
        ).toStrictEqual([["ARRANGER", "Carol"]]);
        expect(
          reopened.getProperty("ARRANGER"),
          `${backend}: ARRANGER reads back`,
        ).toStrictEqual(["Carol"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("replaces a role in an unprojectable TIPL frame with a new readable frame [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      fieldsFrame("TIPL", ["PRODUCER", "Alice", "UNKNOWN_ROLE", "Mystery"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ PRODUCER: ["Carol"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const frames = frameBodies(reopened, "TIPL");
        expect(frames, `${backend}: original plus new frame`).toHaveLength(2);
        const rendered = frames.map((body) => pairs(frameFields(body)));
        expect(
          rendered[0],
          `${backend}: unprojectable frame untouched`,
        ).toStrictEqual([
          ["PRODUCER", "Alice"],
          ["UNKNOWN_ROLE", "Mystery"],
        ]);
        expect(
          rendered[1],
          `${backend}: readable replacement pair`,
        ).toStrictEqual([["PRODUCER", "Carol"]]);
        expect(
          reopened.getProperty("PRODUCER"),
          `${backend}: replacement reads via the property API`,
        ).toStrictEqual(["Carol"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("replaces a role in an odd-length TIPL frame with a new readable frame [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      fieldsFrame("TIPL", ["PRODUCER", "Alice", "ENGINEER"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ PRODUCER: ["Carol"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const frames = frameBodies(reopened, "TIPL");
        expect(frames, `${backend}: odd frame plus new frame`).toHaveLength(2);
        expect(
          frameFields(frames[0]),
          `${backend}: odd frame untouched`,
        ).toStrictEqual(["PRODUCER", "Alice", "ENGINEER"]);
        expect(
          pairs(frameFields(frames[1])),
          `${backend}: readable replacement pair`,
        ).toStrictEqual([["PRODUCER", "Carol"]]);
        expect(
          reopened.getProperty("PRODUCER"),
          `${backend}: replacement reads via the property API`,
        ).toStrictEqual(["Carol"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("updates the projectable copy instead of an unreadable TIPL namesake [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      fieldsFrame("TIPL", ["PRODUCER", "Alice"]),
      fieldsFrame("TIPL", ["PRODUCER", "Bob", "UNKNOWN_ROLE", "Mystery"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ PRODUCER: ["Carol"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const frames = frameBodies(reopened, "TIPL");
        expect(frames, `${backend}: both TIPL frames`).toHaveLength(2);
        const rendered = frames.map((body) => pairs(frameFields(body)));
        expect(
          rendered[0],
          `${backend}: projectable frame updated`,
        ).toStrictEqual([["PRODUCER", "Carol"]]);
        expect(
          rendered[1],
          `${backend}: unprojectable frame untouched`,
        ).toStrictEqual([
          ["PRODUCER", "Bob"],
          ["UNKNOWN_ROLE", "Mystery"],
        ]);
        expect(
          reopened.getProperty("PRODUCER"),
          `${backend}: only the readable value surfaces`,
        ).toStrictEqual(["Carol"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("replaces an instrument in an unprojectable TMCL frame with a new readable frame [taglib-mfmy.3 2a]", async () => {
    // TagLib drops empty chunks when parsing fields, so a frame with an empty
    // instrument parses as the three-field odd frame below and is unreadable.
    const seed = await mp3With([
      fieldsFrame("TMCL", ["Guitar", "Alice", "", "Bob"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ "PERFORMER:GUITAR": ["Carol"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const frames = frameBodies(reopened, "TMCL");
        expect(frames, `${backend}: original plus new frame`).toHaveLength(2);
        expect(
          frameFields(frames[0]),
          `${backend}: unprojectable frame untouched`,
        ).toStrictEqual(["Guitar", "Alice", "Bob"]);
        expect(
          pairs(frameFields(frames[1])),
          `${backend}: readable replacement pair`,
        ).toStrictEqual([["GUITAR", "Carol"]]);
        expect(
          reopened.getProperty("PERFORMER:GUITAR"),
          `${backend}: replacement reads via the property API`,
        ).toStrictEqual(["Carol"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("keeps duplicate roles in two TIPL frames instead of overwriting each other [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      fieldsFrame("TIPL", ["PRODUCER", "Alice"]),
      fieldsFrame("TIPL", ["PRODUCER", "Bob"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ ARRANGER: ["Carol"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const frames = frameBodies(reopened, "TIPL");
        expect(frames, `${backend}: both TIPL frames`).toHaveLength(2);
        const rendered = frames.map((data) => pairs(frameFields(data)));
        expect(rendered, `${backend}: duplicate roles survive`).toStrictEqual([
          [
            ["PRODUCER", "Alice"],
            ["ARRANGER", "Carol"],
          ],
          [["PRODUCER", "Bob"]],
        ]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("a raw TIPL UnknownFrame wins over a TIPL key edit [taglib-mfmy.3 2a]", async () => {
    const raw = cat(
      new Uint8Array([3]),
      enc.encode("RAW"),
      new Uint8Array([0]),
      enc.encode("PAYLOAD"),
    );
    const seed = await mp3With([textFrame("TIT2", "Song")]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setId3v2Frames("TIPL", [raw]);
        file.setProperties({ ARRANGER: ["Carol"] });
        const live = frameBodies(file, "TIPL");
        expect(
          live,
          `${backend}: typed TIPL edit added a second frame`,
        ).toHaveLength(1);
        expect(
          sameBytes(live[0], raw),
          `${backend}: raw UnknownFrame body`,
        ).toBe(true);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const frames = frameBodies(reopened, "TIPL");
        expect(frames, `${backend}: single raw TIPL saved`).toHaveLength(1);
        expect(
          sameBytes(frames[0], raw),
          `${backend}: raw UnknownFrame bytes survived`,
        ).toBe(true);
        expect(
          frames.some((body) => frameFields(body).includes("Carol")),
          `${backend}: typed ARRANGER was ignored while raw owned`,
        ).toBe(false);
      } finally {
        reopened.dispose();
      }
    }
  });

  it("removes TXXX:PRODUCER and the TIPL pair on PRODUCER clear, keeping siblings", async () => {
    const seed = await mp3With([
      textFrame("TIT2", "Song"),
      fieldsFrame("TIPL", ["PRODUCER", "Alice", "ENGINEER", "Dave"]),
      fieldsFrame("TXXX", ["PRODUCER", "Old"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.removeProperty("PRODUCER");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const tip = frameBodies(reopened, "TIPL");
        expect(tip, `${backend}: TIPL frame kept`).toHaveLength(1);
        expect(
          pairs(frameFields(tip[0])),
          `${backend}: TIPL pairs`,
        ).toStrictEqual([["ENGINEER", "Dave"]]);
        const txxx = frameBodies(reopened, "TXXX").filter(
          (body) => frameFields(body)[0]?.toUpperCase() === "PRODUCER",
        );
        expect(txxx, `${backend}: TXXX:PRODUCER removed`).toStrictEqual([]);
        expect(
          reopened.getProperty("PRODUCER"),
          `${backend}: PRODUCER gone`,
        ).toBeUndefined();
        expect(
          reopened.getProperty("ENGINEER"),
          `${backend}: sibling credit kept`,
        ).toStrictEqual(["Dave"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("treats an all-empty grouped-credit value as a clear, keeping siblings [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      fieldsFrame("TIPL", ["PRODUCER", "Alice", "ENGINEER", "Dave"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ PRODUCER: [""] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const tip = frameBodies(reopened, "TIPL");
        expect(tip, `${backend}: TIPL frame kept`).toHaveLength(1);
        expect(
          pairs(frameFields(tip[0])),
          `${backend}: empty PRODUCER removes only its pair`,
        ).toStrictEqual([["ENGINEER", "Dave"]]);
        expect(
          reopened.getProperty("PRODUCER"),
          `${backend}: PRODUCER cleared`,
        ).toBeUndefined();
        expect(
          reopened.getProperty("ENGINEER"),
          `${backend}: sibling credit survives`,
        ).toStrictEqual(["Dave"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("does not serialize a malformed pair for an empty new grouped credit [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([fieldsFrame("TIPL", ["PRODUCER", "Alice"])]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ ENGINEER: [""] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        const tip = frameBodies(reopened, "TIPL");
        expect(tip, `${backend}: TIPL frame kept`).toHaveLength(1);
        expect(
          pairs(frameFields(tip[0])),
          `${backend}: existing pair survives unchanged`,
        ).toStrictEqual([["PRODUCER", "Alice"]]);
        expect(
          reopened.getProperty("ENGINEER"),
          `${backend}: empty new credit not added`,
        ).toBeUndefined();
        expect(
          reopened.getProperty("PRODUCER"),
          `${backend}: PRODUCER still readable`,
        ).toStrictEqual(["Alice"]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("updates and clears a non-ASCII TMCL instrument by UTF-8 key on both backends [taglib-mfmy.3 2a]", async () => {
    const key = "PERFORMER:VIOLÃO";
    const seed = await mp3With([fieldsFrame("TMCL", ["VIOLÃO", "Alice"])]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const first = await taglib.open(seed.slice());
      let updated: Uint8Array;
      try {
        first.setProperties({ [key]: ["Anna"] });
        expect(first.save()).toStrictEqual(true);
        updated = first.getFileBuffer();
      } finally {
        first.dispose();
      }
      const second = await taglib.open(updated);
      let cleared: Uint8Array;
      try {
        expect(
          second.getProperty(key),
          `${backend}: non-ASCII instrument updated`,
        ).toStrictEqual(["Anna"]);
        const frames = frameBodies(second, "TMCL");
        expect(frames, `${backend}: one TMCL frame`).toHaveLength(1);
        expect(
          pairs(frameFields(frames[0])),
          `${backend}: updated pair keeps the instrument`,
        ).toStrictEqual([["VIOLÃO", "Anna"]]);
        second.setProperties({ [key]: [] });
        expect(second.save()).toStrictEqual(true);
        cleared = second.getFileBuffer();
      } finally {
        second.dispose();
      }
      const reopened = await taglib.open(cleared);
      try {
        expect(
          reopened.getProperty(key),
          `${backend}: non-ASCII instrument cleared`,
        ).toBeUndefined();
        expect(
          frameBodies(reopened, "TMCL"),
          `${backend}: emptied TMCL frame removed`,
        ).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("clears the only TIPL pair and edits TMCL in the same delta without stale frames [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      fieldsFrame("TIPL", ["PRODUCER", "Alice"]),
      fieldsFrame("TMCL", ["Guitar", "Bob"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({
          PRODUCER: [],
          "PERFORMER:GUITAR": ["Carol"],
        });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(
          frameBodies(reopened, "TIPL"),
          `${backend}: emptied TIPL frame removed`,
        ).toStrictEqual([]);
        const tmcl = frameBodies(reopened, "TMCL");
        expect(tmcl, `${backend}: TMCL frame kept`).toHaveLength(1);
        expect(pairs(frameFields(tmcl[0]))).toStrictEqual([
          ["Guitar", "Carol"],
        ]);
      } finally {
        reopened.dispose();
      }
    }
  });

  it.fails("edits one TMCL instrument and clears one instrument without touching siblings [taglib-mfmy.3 2a]", async () => {
    const seed = await mp3With([
      fieldsFrame("TMCL", ["Guitar", "Alice", "Drums", "Bob"]),
    ]);
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let edited: Uint8Array;
      try {
        file.setProperties({ "PERFORMER:GUITAR": ["Carol"] });
        expect(file.save()).toStrictEqual(true);
        edited = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(edited);
      try {
        const frames = frameBodies(reopened, "TMCL");
        expect(frames, `${backend}: TMCL frame`).toHaveLength(1);
        expect(
          pairs(frameFields(frames[0])),
          `${backend}: sibling instrument and spelling kept`,
        ).toStrictEqual([
          ["Guitar", "Carol"],
          ["Drums", "Bob"],
        ]);
        expect(
          reopened.getProperty("PERFORMER:DRUMS"),
          `${backend}: sibling reads back`,
        ).toStrictEqual(["Bob"]);
      } finally {
        reopened.dispose();
      }

      const clearFile = await taglib.open(edited.slice());
      let cleared: Uint8Array;
      try {
        clearFile.removeProperty("PERFORMER:DRUMS");
        expect(clearFile.save()).toStrictEqual(true);
        cleared = clearFile.getFileBuffer();
      } finally {
        clearFile.dispose();
      }
      const afterClear = await taglib.open(cleared);
      try {
        const frames = frameBodies(afterClear, "TMCL");
        expect(frames, `${backend}: TMCL frame kept`).toHaveLength(1);
        expect(
          pairs(frameFields(frames[0])),
          `${backend}: remaining instrument`,
        ).toStrictEqual([["Guitar", "Carol"]]);
        expect(
          afterClear.getProperty("PERFORMER:DRUMS"),
          `${backend}: cleared instrument gone`,
        ).toBeUndefined();
      } finally {
        afterClear.dispose();
      }
    }
  });
});

// --- Matroska Tags ----------------------------------------------------------

interface EbmlChild {
  id: number;
  dataStart: number;
  dataEnd: number;
}

function readEbmlVint(
  buf: Uint8Array,
  offset: number,
  keepMarker: boolean,
): { value: number; length: number } {
  const first = buf[offset];
  if (first === 0) throw new Error(`invalid EBML vint at ${offset}`);
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  let value = keepMarker ? first : first & (mask - 1);
  for (let i = 1; i < length; i++) value = value * 256 + buf[offset + i];
  return { value, length };
}

function ebmlChildren(
  buf: Uint8Array,
  start: number,
  end: number,
): EbmlChild[] {
  const children: EbmlChild[] = [];
  let p = start;
  while (p + 2 <= end) {
    const id = readEbmlVint(buf, p, true);
    const size = readEbmlVint(buf, p + id.length, false);
    const dataStart = p + id.length + size.length;
    const dataEnd = dataStart + size.value;
    if (size.value < 0 || dataEnd > end) break;
    children.push({ id: id.value, dataStart, dataEnd });
    p = dataEnd;
  }
  return children;
}

function readUint(buf: Uint8Array, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) value = value * 256 + buf[i];
  return value;
}

interface SimpleTagRecord {
  name: string;
  value: string;
  language: string;
  defaultLanguage: boolean;
  targetTypeValue: number;
  trackUid: number;
  nameStart: number;
  languageStart: number;
  languageLength: number;
  defaultStart: number;
  defaultLength: number;
  dataStart: number;
  dataEnd: number;
}

const EBML_SEGMENT = 0x18538067;
const EBML_TAGS = 0x1254c367;
const EBML_TAG = 0x7373;
const EBML_TARGETS = 0x63c0;
const EBML_SIMPLE_TAG = 0x67c8;
const EBML_TAG_NAME = 0x45a3;
const EBML_TAG_STRING = 0x4487;
const EBML_TAG_LANGUAGE = 0x447a;
const EBML_TAG_LANGUAGE_DEFAULT = 0x4484;
const EBML_TARGET_TYPE_VALUE = 0x68ca;
const EBML_TRACK_UID = 0x63c5;

function parseSimpleTags(buf: Uint8Array): SimpleTagRecord[] {
  const out: SimpleTagRecord[] = [];
  for (const top of ebmlChildren(buf, 0, buf.length)) {
    if (top.id !== EBML_SEGMENT) continue;
    for (const segment of ebmlChildren(buf, top.dataStart, top.dataEnd)) {
      if (segment.id !== EBML_TAGS) continue;
      for (const tag of ebmlChildren(buf, segment.dataStart, segment.dataEnd)) {
        if (tag.id !== EBML_TAG) continue;
        let targetTypeValue = 0;
        let trackUid = 0;
        const records: SimpleTagRecord[] = [];
        for (const child of ebmlChildren(buf, tag.dataStart, tag.dataEnd)) {
          if (child.id === EBML_TARGETS) {
            for (const target of ebmlChildren(
              buf,
              child.dataStart,
              child.dataEnd,
            )) {
              if (target.id === EBML_TARGET_TYPE_VALUE) {
                targetTypeValue = readUint(
                  buf,
                  target.dataStart,
                  target.dataEnd,
                );
              } else if (target.id === EBML_TRACK_UID) {
                trackUid = readUint(buf, target.dataStart, target.dataEnd);
              }
            }
          } else if (child.id === EBML_SIMPLE_TAG) {
            const record: SimpleTagRecord = {
              name: "",
              value: "",
              language: "",
              defaultLanguage: true,
              targetTypeValue,
              trackUid,
              nameStart: child.dataStart,
              languageStart: child.dataStart,
              languageLength: 0,
              defaultStart: child.dataStart,
              defaultLength: 0,
              dataStart: child.dataStart,
              dataEnd: child.dataEnd,
            };
            for (const field of ebmlChildren(
              buf,
              child.dataStart,
              child.dataEnd,
            )) {
              const payload = buf.subarray(field.dataStart, field.dataEnd);
              if (field.id === EBML_TAG_NAME) {
                record.name = decUtf8.decode(payload);
                record.nameStart = field.dataStart;
              } else if (field.id === EBML_TAG_STRING) {
                record.value = decUtf8.decode(payload);
              } else if (field.id === EBML_TAG_LANGUAGE) {
                record.language = decUtf8.decode(payload);
                record.languageStart = field.dataStart;
                record.languageLength = payload.length;
              } else if (field.id === EBML_TAG_LANGUAGE_DEFAULT) {
                record.defaultLanguage =
                  readUint(buf, field.dataStart, field.dataEnd) !== 0;
                record.defaultStart = field.dataStart;
                record.defaultLength = payload.length;
              }
            }
            records.push(record);
          }
        }
        out.push(...records);
      }
    }
  }
  return out;
}

let matroskaSeedPromise: Promise<Uint8Array> | undefined;

/**
 * A Matroska file with a French (language "fra", defaultLanguage false)
 * TITLE SimpleTag and a COMPOSER tag. Built once through the library (so the
 * Tags element is valid EBML), then the TITLE tag's language and default flag
 * are patched to the non-default values the writer would otherwise lose.
 */
function matroskaSeed(): Promise<Uint8Array> {
  matroskaSeedPromise ??= (async () => {
    const src = new Uint8Array(await readFile(FIXTURE_PATH.mka));
    const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
    const file = await taglib.open(src);
    let bytes: Uint8Array;
    try {
      file.setProperties({ TITLE: ["Titre Français"], COMPOSER: ["Jean"] });
      expect(file.save()).toStrictEqual(true);
      bytes = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const patched = new Uint8Array(bytes);
    const title = parseSimpleTags(patched).find(
      (tag) => tag.name === "TITLE" && tag.targetTypeValue === 30,
    );
    if (title === undefined) throw new Error("seed has no TITLE SimpleTag");
    if (title.languageLength !== 3 || title.defaultLength !== 1) {
      throw new Error("unexpected TITLE language/default element sizes");
    }
    patched.set(enc.encode("fra"), title.languageStart);
    patched.set(new Uint8Array([0]), title.defaultStart);
    return patched;
  })();
  return matroskaSeedPromise;
}

/** Minimal one-byte EBML size vint for lengths below 127. */
function ebmlSize(length: number): Uint8Array {
  if (length >= 0x7f) throw new Error(`size vint too large: ${length}`);
  return new Uint8Array([0x80 | length]);
}

function ebmlString(id: readonly number[], text: string): Uint8Array {
  const payload = enc.encode(text);
  return cat(new Uint8Array(id), ebmlSize(payload.length), payload);
}

/**
 * Replace the track-UID-scoped DURATION SimpleTag with a TITLE SimpleTag of
 * the same serialized length, so no parent EBML size changes. The seed then
 * has both a global French TITLE and a track-scoped TITLE at target 30.
 */
async function matroskaUidTitleSeed(): Promise<Uint8Array> {
  const seed = (await matroskaSeed()).slice();
  const record = parseSimpleTags(seed).find(
    (tag) => tag.name === "DURATION" && tag.trackUid !== 0,
  );
  if (record === undefined) {
    throw new Error("seed has no UID-scoped DURATION SimpleTag");
  }
  const bodyLength = record.dataEnd - record.dataStart;
  const name = ebmlString([0x45, 0xa3], "TITLE");
  const language = ebmlString([0x44, 0x7a], "en");
  const defaultFlag = cat(
    new Uint8Array([0x44, 0x84]),
    ebmlSize(1),
    new Uint8Array([0]),
  );
  const overhead = name.length + language.length + defaultFlag.length + 3;
  const valueLength = bodyLength - overhead;
  if (valueLength <= 0) throw new Error("DURATION SimpleTag too small");
  const value = ("Track UID Title" + ".".repeat(64)).slice(0, valueLength);
  const valueEl = ebmlString([0x44, 0x87], value);
  const body = cat(name, valueEl, language, defaultFlag);
  if (body.length !== bodyLength) {
    throw new Error(
      `replacement SimpleTag length ${body.length} != ${bodyLength}`,
    );
  }
  seed.set(body, record.dataStart);
  return seed;
}

/** The Matroska seed with the physical SimpleTag name "Composer" (mixed case). */
async function matroskaMixedCaseSeed(): Promise<Uint8Array> {
  const seed = (await matroskaSeed()).slice();
  const record = parseSimpleTags(seed).find((tag) => tag.name === "COMPOSER");
  if (record === undefined) throw new Error("seed has no COMPOSER SimpleTag");
  seed.set(enc.encode("Composer"), record.nameStart);
  return seed;
}

describe("Matroska physical SimpleTag edits", () => {
  async function openAndSave(
    backend: Backend,
    seed: Uint8Array,
    edit: (file: AudioFile) => void,
  ): Promise<{
    saved: Uint8Array;
    properties: Record<string, unknown>;
  }> {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(seed.slice());
    let saved: Uint8Array;
    try {
      edit(file);
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    let properties: Record<string, unknown>;
    try {
      properties = reopened.properties();
    } finally {
      reopened.dispose();
    }
    return { saved, properties };
  }

  for (const backend of BACKENDS) {
    it.fails(`[${backend}] unrelated COMPOSER write preserves TITLE language, default flag, target and value [taglib-mfmy.3 2a]`, async () => {
      const seed = await matroskaSeed();
      const { saved, properties } = await openAndSave(backend, seed, (file) =>
        file.setProperties({ COMPOSER: ["Carol"] }),
      );
      const tags = parseSimpleTags(saved);
      const title = tags.find(
        (tag) => tag.name === "TITLE" && tag.targetTypeValue === 30,
      );
      expect(title, `${backend}: TITLE tag still present`).toBeDefined();
      expect(title?.value).toStrictEqual("Titre Français");
      expect(title?.language).toStrictEqual("fra");
      expect(title?.defaultLanguage).toStrictEqual(false);
      expect(title?.targetTypeValue).toStrictEqual(30);
      const composer = tags.find((tag) => tag.name === "COMPOSER");
      expect(composer?.value).toStrictEqual("Carol");
      expect(
        tags.some(
          (tag) =>
            tag.name === "TITLE" &&
            tag.targetTypeValue === 50 &&
            tag.value === "Parade",
        ),
        `${backend}: sibling album TITLE kept`,
      ).toBe(true);
      expect(
        tags.some(
          (tag) =>
            tag.name === "ENCODER" && tag.value === "Lavc62.11.100 libopus",
        ),
        `${backend}: UID-scoped ENCODER entry kept`,
      ).toBe(true);
      expect(properties.title).toStrictEqual(["Titre Français"]);
      expect(properties.composer).toStrictEqual(["Carol"]);
    });

    it.fails(`[${backend}] clearing COMPOSER removes only that SimpleTag [taglib-mfmy.3 2a]`, async () => {
      const seed = await matroskaSeed();
      const { saved, properties } = await openAndSave(backend, seed, (file) =>
        file.setProperties({ COMPOSER: [] }),
      );
      const tags = parseSimpleTags(saved);
      expect(
        tags.filter((tag) => tag.name === "COMPOSER"),
        `${backend}: COMPOSER SimpleTag removed`,
      ).toStrictEqual([]);
      const title = tags.find(
        (tag) => tag.name === "TITLE" && tag.targetTypeValue === 30,
      );
      expect(title?.value).toStrictEqual("Titre Français");
      expect(title?.language).toStrictEqual("fra");
      expect(title?.defaultLanguage).toStrictEqual(false);
      expect(properties.composer).toBeUndefined();
      expect(properties.title).toStrictEqual(["Titre Français"]);
    });

    const titleSurfaces: ReadonlyArray<
      readonly [string, (file: AudioFile) => void]
    > = [
      ["setProperty", (file) => file.setProperty("TITLE", "New Global")],
      ["tag().setTitle", (file) => file.tag().setTitle("New Global")],
      [
        "setProperties",
        (file) => file.setProperties({ TITLE: ["New Global"] }),
      ],
    ];

    it.fails(`[${backend}] every TITLE write surface updates the global tag and keeps the UID-scoped TITLE [taglib-mfmy.3 2a]`, async () => {
      const seed = await matroskaUidTitleSeed();
      const uidBefore = parseSimpleTags(seed).find(
        (tag) => tag.name === "TITLE" && tag.trackUid !== 0,
      );
      if (uidBefore === undefined) {
        throw new Error("UID-scoped TITLE missing from seed");
      }
      for (const [surface, edit] of titleSurfaces) {
        const { saved } = await openAndSave(backend, seed, edit);
        const tags = parseSimpleTags(saved);
        const uid = tags.filter(
          (tag) =>
            tag.name === "TITLE" &&
            tag.trackUid === uidBefore.trackUid &&
            tag.trackUid !== 0,
        );
        expect(uid, `${backend}/${surface}: UID TITLE kept`).toHaveLength(1);
        expect(uid[0].value).toStrictEqual(uidBefore.value);
        expect(uid[0].language).toStrictEqual(uidBefore.language);
        expect(uid[0].defaultLanguage).toStrictEqual(uidBefore.defaultLanguage);
        expect(uid[0].targetTypeValue).toStrictEqual(uidBefore.targetTypeValue);
        const global = tags.filter(
          (tag) =>
            tag.name === "TITLE" &&
            tag.trackUid === 0 &&
            tag.targetTypeValue === 30,
        );
        expect(global, `${backend}/${surface}: one global TITLE`).toHaveLength(
          1,
        );
        expect(global[0].value, `${backend}/${surface}: value`).toStrictEqual(
          "New Global",
        );
        expect(
          global[0].language,
          `${backend}/${surface}: French language preserved`,
        ).toStrictEqual("fra");
        expect(
          global[0].defaultLanguage,
          `${backend}/${surface}: default flag preserved`,
        ).toStrictEqual(false);
      }
    });

    it(`[${backend}] scalar/typed TITLE clears remove only the unqualified global TITLE`, async () => {
      const seed = await matroskaUidTitleSeed();
      const clears: ReadonlyArray<
        readonly [string, (file: AudioFile) => void]
      > = [
        ["setProperty", (file) => file.setProperty("TITLE", "")],
        ["tag().setTitle", (file) => file.tag().setTitle("")],
      ];
      for (const [surface, edit] of clears) {
        const { saved } = await openAndSave(backend, seed, edit);
        const tags = parseSimpleTags(saved);
        expect(
          tags.filter(
            (tag) =>
              tag.name === "TITLE" &&
              tag.trackUid === 0 &&
              tag.targetTypeValue === 30,
          ),
          `${backend}/${surface}: global TITLE cleared`,
        ).toStrictEqual([]);
        expect(
          tags.some((tag) => tag.name === "TITLE" && tag.trackUid !== 0),
          `${backend}/${surface}: UID TITLE kept`,
        ).toStrictEqual(true);
      }
    });

    it.fails(`[${backend}] mixed-case physical SimpleTag names update and clear through canonical keys [taglib-mfmy.3 2a]`, async () => {
      const seed = await matroskaMixedCaseSeed();
      const updated = await openAndSave(backend, seed, (file) =>
        file.setProperties({ COMPOSER: ["Carol"] }),
      );
      expect(
        updated.properties.composer,
        `${backend}: mixed-case value reads back`,
      ).toStrictEqual(["Carol"]);
      const composers = parseSimpleTags(updated.saved).filter(
        (tag) => tag.name.toUpperCase() === "COMPOSER",
      );
      expect(composers, `${backend}: one physical composer`).toHaveLength(1);
      expect(
        composers[0].name,
        `${backend}: physical spelling preserved on replacement`,
      ).toStrictEqual("Composer");
      expect(composers[0].value).toStrictEqual("Carol");

      const cleared = await openAndSave(backend, updated.saved, (file) =>
        file.setProperties({ COMPOSER: [] }),
      );
      expect(
        parseSimpleTags(cleared.saved).filter(
          (tag) => tag.name.toUpperCase() === "COMPOSER",
        ),
        `${backend}: removeProperty matches mixed-case Composer`,
      ).toStrictEqual([]);
      expect(cleared.properties.composer).toBeUndefined();
    });
  }
});

// --- MP4 advisory ownership ------------------------------------------------

/**
 * Insert a third-party-style freeform ITUNESADVISORY atom
 * (----:com.apple.iTunes:ITUNESADVISORY) into the moov/udta/meta/ilst tree.
 * Same byte surgery as tests/advisory.test.ts:232-259.
 */
function addFreeformITunesAdvisory(buf: Uint8Array, value: number): Uint8Array {
  const u8 = buf;
  const sizeAt = (p: number): number =>
    new DataView(u8.buffer, u8.byteOffset + p, 8).getUint32(0, false);
  const find = (start: number, end: number, type: string): number => {
    let p = start;
    while (p + 8 <= end) {
      const s = sizeAt(p);
      if (s < 8) return -1;
      if (new TextDecoder().decode(u8.slice(p + 4, p + 8)) === type) return p;
      p += s;
    }
    return -1;
  };
  const moov = find(0, u8.length, "moov");
  if (moov < 0) throw new Error("no moov in fixture");
  const moovEnd = moov + sizeAt(moov);
  const udta = find(moov + 8, moovEnd, "udta");
  if (udta < 0) throw new Error("no udta in fixture");
  const udtaEnd = udta + sizeAt(udta);
  const meta = find(udta + 8, udtaEnd, "meta");
  if (meta < 0) throw new Error("no meta in fixture");
  const metaEnd = meta + sizeAt(meta);
  const ilst = find(meta + 12, metaEnd, "ilst");
  if (ilst < 0) throw new Error("no ilst in fixture");

  const chunk = (type: string, payload: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, 8 + payload.length, false);
    out.set(enc.encode(type), 4);
    out.set(payload, 8);
    return out;
  };
  const ver = new Uint8Array(4);
  const mean = chunk(
    "mean",
    new Uint8Array([...ver, ...enc.encode("com.apple.iTunes")]),
  );
  const name = chunk(
    "name",
    new Uint8Array([...ver, ...enc.encode("ITUNESADVISORY")]),
  );
  const data = chunk("data", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, value]));
  const item = chunk("----", new Uint8Array([...mean, ...name, ...data]));

  const ilstSize = sizeAt(ilst);
  const ilstPayloadEnd = ilst + 8 + (ilstSize - 8);
  const out = new Uint8Array(u8.length + item.length);
  out.set(u8.slice(0, ilstPayloadEnd), 0);
  out.set(item, ilstPayloadEnd);
  out.set(u8.slice(ilstPayloadEnd), ilstPayloadEnd + item.length);
  for (const p of [ilst, meta, udta, moov]) {
    new DataView(out.buffer, out.byteOffset + p, 8).setUint32(
      0,
      sizeAt(p) + item.length,
      false,
    );
  }
  return out;
}

/** The 1-byte value of the MP4 rtng item if present. */
function rtngByte(buf: Uint8Array): number | undefined {
  const idx = containsTextOffset(buf, "rtng");
  if (idx === -1) return undefined;
  const marker = new TextDecoder().decode(buf.slice(idx + 8, idx + 12));
  if (marker !== "data") return undefined;
  return buf[idx + 20];
}

function containsTextOffset(buf: Uint8Array, text: string): number {
  const needle = enc.encode(text);
  for (let i = 0; i + needle.length <= buf.length; i++) {
    let hit = true;
    for (let j = 0; j < needle.length; j++) {
      if (buf[i + j] !== needle[j]) {
        hit = false;
        break;
      }
    }
    if (hit) return i;
  }
  return -1;
}

let advisorySeedPromise: Promise<Uint8Array> | undefined;

function thirdPartyAdvisorySeed(): Promise<Uint8Array> {
  advisorySeedPromise ??= (async () => {
    const src = new Uint8Array(await readFile(FIXTURE_PATH.m4a));
    const patched = addFreeformITunesAdvisory(src, 2);
    if (!containsText(patched, "ITUNESADVISORY")) {
      throw new Error("seed has no ITUNESADVISORY atom");
    }
    return patched;
  })();
  return advisorySeedPromise;
}

describe("MP4 advisory atom ownership", () => {
  for (const backend of BACKENDS) {
    it.fails(`[${backend}] unrelated title edit keeps the third-party ITUNESADVISORY atom [taglib-mfmy.5 2d]`, async () => {
      const seed = await thirdPartyAdvisorySeed();
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ TITLE: ["New Title"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        containsText(saved, "ITUNESADVISORY"),
        `${backend}: third-party advisory atom survived the title write`,
      ).toBe(true);
      const reopened = await taglib.open(saved);
      try {
        expect(reopened.tag().title).toStrictEqual("New Title");
        expect(
          reopened
            .getMP4FreeformItems()
            .some((item) => item.name === "ITUNESADVISORY"),
          `${backend}: freeform item still readable`,
        ).toBe(true);
      } finally {
        reopened.dispose();
      }
    });

    it.fails(`[${backend}] a real advisory write still updates rtng and drops the freeform atom [taglib-mfmy.5 2d]`, async () => {
      const seed = await thirdPartyAdvisorySeed();
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const file = await taglib.open(seed.slice());
      let saved: Uint8Array;
      try {
        file.setProperties({ ITUNESADVISORY: ["1"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(rtngByte(saved), `${backend}: rtng byte`).toStrictEqual(1);
      expect(
        containsText(saved, "ITUNESADVISORY"),
        `${backend}: freeform advisory removed`,
      ).toBe(false);
      const reopened = await taglib.open(saved);
      try {
        expect(
          reopened.getProperty("ITUNESADVISORY"),
          `${backend}: advisory reads back`,
        ).toStrictEqual(["1"]);
      } finally {
        reopened.dispose();
      }
    });
  }

  it("setProperties({}) is a no-op producing the same bytes on both backends", async () => {
    const seed = await thirdPartyAdvisorySeed();
    const results: Uint8Array[] = [];
    for (const backend of BACKENDS) {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const baselineFile = await taglib.open(seed.slice());
      let baseline: Uint8Array;
      try {
        expect(baselineFile.save()).toStrictEqual(true);
        baseline = baselineFile.getFileBuffer();
      } finally {
        baselineFile.dispose();
      }
      const emptyFile = await taglib.open(seed.slice());
      let emptied: Uint8Array;
      try {
        emptyFile.setProperties({});
        expect(emptyFile.save()).toStrictEqual(true);
        emptied = emptyFile.getFileBuffer();
      } finally {
        emptyFile.dispose();
      }
      expect(
        sameBytes(emptied, baseline),
        `${backend}: setProperties({}) must not change saved bytes`,
      ).toBe(true);
      expect(
        containsText(emptied, "ITUNESADVISORY"),
        `${backend}: third-party advisory atom survived`,
      ).toBe(true);
      results.push(emptied);
    }
    expect(
      sameBytes(results[0], results[1]),
      "WASI and Embind saved bytes match",
    ).toBe(true);
  });
});
