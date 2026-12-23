/**
 * Raw ID3v2 frame construction must not depend on the source tag's version or
 * flags: incoming bodies are synthesized as v2.4-shaped frames and TagLib's
 * render() converts them to the output save version afterwards.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const enc = new TextEncoder();
const decLatin1 = new TextDecoder("latin1");

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function synchsafe(value: number): Uint8Array {
  return new Uint8Array([
    (value >> 21) & 0x7f,
    (value >> 14) & 0x7f,
    (value >> 7) & 0x7f,
    value & 0x7f,
  ]);
}

async function mp3Audio(): Promise<Uint8Array> {
  const plain = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
  const tagSize =
    (plain[6] << 21) | (plain[7] << 14) | (plain[8] << 7) | plain[9];
  let audio = plain.subarray(10 + tagSize);
  if (
    audio.length >= 128 &&
    decLatin1.decode(audio.subarray(audio.length - 128, audio.length - 125)) ===
      "TAG"
  ) {
    audio = audio.subarray(0, audio.length - 128);
  }
  return audio;
}

/** A minimal ID3v2.2 tag (3-char frame IDs, 6-byte frame headers). */
function v22Tag(frames: Array<[id: string, body: Uint8Array]>): Uint8Array {
  const encoded = frames.map(([id, body]) => {
    const frame = new Uint8Array(6 + body.length);
    frame.set(enc.encode(id), 0);
    frame[3] = (body.length >> 16) & 0xff;
    frame[4] = (body.length >> 8) & 0xff;
    frame[5] = body.length & 0xff;
    frame.set(body, 6);
    return frame;
  });
  const body = cat(...encoded);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([2, 0, 0]),
    synchsafe(body.length),
    body,
  );
}

/** A minimal ID3v2.4 tag with explicit tag-header flags. */
function v24Tag(
  frames: Array<[id: string, body: Uint8Array]>,
  flags = 0,
): Uint8Array {
  const encoded = frames.map(([id, body]) =>
    cat(enc.encode(id), synchsafe(body.length), new Uint8Array(2), body),
  );
  const body = cat(...encoded);
  return cat(
    enc.encode("ID3"),
    new Uint8Array([4, 0, flags]),
    synchsafe(body.length),
    body,
  );
}

function utf8Text(text: string): Uint8Array {
  return new Uint8Array([0x03, ...enc.encode(text)]);
}

function commBody(language: string, text: string): Uint8Array {
  return cat(
    new Uint8Array([0x03]),
    enc.encode(language),
    new Uint8Array([0]),
    enc.encode(text),
  );
}

describe("raw ID3v2 frames on non-v4 source tags", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] a v2.2 source tag keeps raw COMM and TIT2 writes after save+reopen`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const source = cat(
        v22Tag([["TT2", new Uint8Array([0x00, ...enc.encode("Old Title")])]]),
        await mp3Audio(),
      );
      const file = await taglib.open(source);
      const titleBody = utf8Text("Raw v22 Title");
      const comment = commBody("eng", "Raw v22 Comment");
      let saved: Uint8Array;
      try {
        file.setId3v2Frames("TIT2", [titleBody]);
        file.setId3v2Frames("COMM", [comment]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(reopened.tag().title).toStrictEqual("Raw v22 Title");
        expect(reopened.tag().comment).toStrictEqual("Raw v22 Comment");
        expect(
          reopened.getId3v2Frames("COMM").map((f) => [...f.data]),
        ).toStrictEqual([[...comment]]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] a v2.2 source title body reads intact and survives a raw copy`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const body = new Uint8Array([0x00, ...enc.encode("Old Title")]);
      const source = cat(v22Tag([["TT2", body]]), await mp3Audio());
      const file = await taglib.open(source);
      let saved: Uint8Array;
      try {
        const frames = file.getId3v2Frames("TIT2");
        expect(frames.length).toStrictEqual(1);
        expect([...frames[0].data]).toStrictEqual([...body]);
        file.setId3v2Frames("TIT2", [frames[0].data]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(reopened.tag().title).toStrictEqual("Old Title");
        expect(
          reopened.getId3v2Frames("TIT2").map((frame) => [...frame.data]),
        ).toStrictEqual([[...body]]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] an unsynchronized v2.4 source preserves a raw unmodeled body verbatim`, async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const source = cat(
        v24Tag([["TIT2", utf8Text("Source Title")]], 0x80),
        await mp3Audio(),
      );
      const body = new Uint8Array([0xff, 0x00, 0xe1]);
      const file = await taglib.open(source);
      let saved: Uint8Array;
      try {
        file.setId3v2Frames("NCON", [body]);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(saved);
      try {
        expect(
          reopened.getId3v2Frames("NCON").map((f) => [...f.data]),
        ).toStrictEqual([[...body]]);
      } finally {
        reopened.dispose();
      }
    });
  }
});
