/**
 * @fileoverview Raw ID3v2 frame API tests (taglib-b67).
 *
 * Public-API parity scenarios on both backends.
 */

import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectThrows } from "./_assert-helpers.ts";
import {
  MetadataError,
  UnsupportedFormatError,
} from "../src/errors/classes.ts";
import { TagLib } from "../src/taglib.ts";
import type { Id3v2Frame } from "../src/index.ts";

const MP3_FIXTURE = "tests/test-files/mp3/kiss-snippet.mp3";
const FLAC_FIXTURE = "tests/test-files/flac/kiss-snippet.flac";

// Both backends: the parity matrix for the raw ID3v2 frame API.
const BACKENDS = ["wasi", "emscripten"] as const;

/**
 * The physical trailing ID3v1 block, or undefined. Inspecting the bytes is the
 * only honest way to prove TagLib's Duplicate pass ran: the typed readers fall
 * back to ID3v2, so a missing ID3v1 block is invisible through them (and
 * stripId3Tags is a FLAC-only API, a no-op on MP3).
 */
function trailingId3v1(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 128) return undefined;
  const block = bytes.subarray(bytes.length - 128);
  return new TextDecoder("latin1").decode(block.subarray(0, 3)) === "TAG"
    ? block
    : undefined;
}

/** A raw ID3v2 text-frame body: UTF-8 encoding byte + text. */
function utf8TextFrame(text: string): Uint8Array {
  return new Uint8Array([0x03, ...new TextEncoder().encode(text)]);
}

/** One fixed-width field of an ID3v1 block (Latin-1, NUL-terminated). */
function id3v1Text(
  block: Uint8Array | undefined,
  offset: number,
  width: number,
): string {
  if (block === undefined) return "";
  const raw = block.subarray(offset, offset + width);
  const nul = raw.indexOf(0);
  return new TextDecoder("latin1").decode(
    nul === -1 ? raw : raw.subarray(0, nul),
  );
}

async function openMp3(backend: (typeof BACKENDS)[number]) {
  const taglib = await TagLib.initialize({ forceWasmType: backend });
  return {
    taglib,
    file: await taglib.open(new Uint8Array(await readFile(MP3_FIXTURE))),
  };
}

for (const backend of BACKENDS) {
  it(`[${backend}] set/save/reopen round-trips vendor frames byte-identically`, async () => {
    const { taglib, file } = await openMp3(backend);
    const body = new Uint8Array([0x10, 0x20, 0x30]);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("RGAD", [body]);
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      const frames: Id3v2Frame[] = reopened.getId3v2Frames("RGAD");
      expect(frames.length).toStrictEqual(1);
      expect([...frames[0].data]).toStrictEqual([...body]);
    } finally {
      reopened.dispose();
    }
  });

  it(`[${backend}] a tagless MP3 yields no ID3v2 frames`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    // bitrate-mode fixtures are tagless LAME frames
    const file = await taglib.open(
      new Uint8Array(
        await readFile("tests/test-files/mp3/bitrate-mode/no-xing.mp3"),
      ),
    );
    try {
      expect(file.getId3v2Frames()).toStrictEqual([]);
    } finally {
      file.dispose();
    }
  });

  // MPEG::File::read() ends with ID3v2Tag(true) (mpegfile.cpp:510-512): a
  // tagless MP3 still has a live, empty ID3v2 tag. hasID3v2Tag() reports only
  // the on-disk location (mpegfile.cpp:462-465), so gating the raw readers and
  // removals on it made a pending write invisible and unremovable, and the
  // "deleted" frame was then written by save().
  it(`[${backend}] a raw frame on a tagless MP3 reads back and removes before save`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(
      new Uint8Array(
        await readFile("tests/test-files/mp3/bitrate-mode/no-xing.mp3"),
      ),
    );
    const body = new Uint8Array([0x10, 0x20, 0x30]);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("NCON", [body]);
      const pending = file.getId3v2Frames("NCON");
      expect(pending.length).toStrictEqual(1);
      expect([...pending[0].data]).toStrictEqual([...body]);

      file.removeId3v2Frames("NCON");
      expect(file.getId3v2Frames("NCON")).toStrictEqual([]);

      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    // The saved bytes are the contract: no NCON frame may survive the removal.
    expect(
      new TextDecoder("latin1").decode(out).includes("NCON"),
    ).toStrictEqual(false);
    const reopened = await taglib.open(out);
    try {
      expect(reopened.getId3v2Frames("NCON")).toStrictEqual([]);
    } finally {
      reopened.dispose();
    }
  });

  it(`[${backend}] removing one ID preserves another ID's frame bytes`, async () => {
    const { taglib, file } = await openMp3(backend);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("RGAD", [new Uint8Array([1, 2])]);
      file.setId3v2Frames("NCON", [new Uint8Array([3, 4])]);
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    let removed: Uint8Array;
    try {
      reopened.removeId3v2Frames("RGAD");
      reopened.save();
      removed = reopened.getFileBuffer();
    } finally {
      reopened.dispose();
    }
    const final = await taglib.open(removed);
    try {
      expect(final.getId3v2Frames("RGAD")).toStrictEqual([]);
      // Content, not count: a count-only guard stays green while the payload
      // is destroyed (AGENTS.md observed-failing doctrine).
      expect(
        final.getId3v2Frames("NCON").map((f) => [...f.data]),
      ).toStrictEqual([[3, 4]]);
    } finally {
      final.dispose();
    }
  });

  it(`[${backend}] an unrelated typed write preserves an existing raw frame`, async () => {
    const { taglib, file } = await openMp3(backend);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("NCON", [new Uint8Array([9, 9, 9])]);
      file.tag().setTitle("New Title");
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      const ncon = reopened.getId3v2Frames("NCON");
      expect(ncon.length).toStrictEqual(1);
      expect([...ncon[0].data]).toStrictEqual([9, 9, 9]);
    } finally {
      reopened.dispose();
    }
  });

  it(`[${backend}] get after set reflects pending (unsaved) raw writes`, async () => {
    const { file } = await openMp3(backend);
    try {
      const body = new Uint8Array([7, 7]);
      file.setId3v2Frames("NCON", [body]);
      const frames = file.getId3v2Frames("NCON");
      expect(frames.length).toStrictEqual(1);
      expect([...frames[0].data]).toStrictEqual([...body]);
    } finally {
      file.dispose();
    }
  });

  // M5: WASI's staged-frame read used to return the staged Uint8Array by
  // reference, so mutating a returned frame's data corrupted internal staged
  // state for later reads/saves. Embind already returns fresh copies.
  it(`[${backend}] mutating a returned staged frame does not corrupt staged state`, async () => {
    const { file } = await openMp3(backend);
    try {
      const body = new Uint8Array([1, 2, 3]);
      file.setId3v2Frames("NCON", [body]);
      const first = file.getId3v2Frames("NCON");
      first[0].data[0] = 0xff; // mutate the returned copy
      const second = file.getId3v2Frames("NCON");
      expect([...second[0].data]).toStrictEqual([1, 2, 3]);
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] removeId3v2Frames deletes all instances of the ID`, async () => {
    const { taglib, file } = await openMp3(backend);
    let out: Uint8Array;
    try {
      // Owner-prefixed bodies: PRIV re-normalizes its owner+data framing, so
      // bare payloads would collapse to indistinguishable frames — a count
      // assertion would be the only surviving check (the ast-grep proxy rule).
      file.setId3v2Frames("PRIV", [
        new Uint8Array([0x41, 0x00, 0x01]), // owner "A", data [1]
        new Uint8Array([0x42, 0x00, 0x02]), // owner "B", data [2]
      ]);
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    let out2: Uint8Array;
    try {
      // Content, not count: both seeded owners AND payloads must survive the
      // round-trip (a count-only guard stays green while payloads are lost).
      expect(
        reopened.getId3v2Frames("PRIV").map((f) => [...f.data]),
      ).toStrictEqual([
        [65, 0, 1],
        [66, 0, 2],
      ]);
      reopened.removeId3v2Frames("PRIV");
      expect(reopened.getId3v2Frames("PRIV")).toStrictEqual([]);
      reopened.save();
      out2 = reopened.getFileBuffer();
    } finally {
      reopened.dispose();
    }
    const final = await taglib.open(out2);
    try {
      expect(final.getId3v2Frames("PRIV")).toStrictEqual([]);
    } finally {
      final.dispose();
    }
  });

  it(`[${backend}] getId3v2Frames() without ID lists standard frames too`, async () => {
    const { file } = await openMp3(backend);
    try {
      file.tag().setTitle("List Test");
      file.save();
      const all = file.getId3v2Frames();
      expect(all.some((f) => f.id === "TIT2")).toBeTruthy();
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] invalid frame IDs and empty bodies throw typed errors`, async () => {
    const { file } = await openMp3(backend);
    try {
      expectThrows(
        () => file.setId3v2Frames("bad!", [new Uint8Array([1])]),
        MetadataError,
      );
      expectThrows(() => file.getId3v2Frames("toolong"), MetadataError);
      expectThrows(
        () => file.setId3v2Frames("PRIV", [new Uint8Array(0)]),
        MetadataError,
      );
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] non-MP3 files throw UnsupportedFormatError`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(
      new Uint8Array(await readFile(FLAC_FIXTURE)),
    );
    try {
      expectThrows(() => file.getId3v2Frames(), UnsupportedFormatError);
      expectThrows(
        () => file.setId3v2Frames("RGAD", [new Uint8Array([1])]),
        UnsupportedFormatError,
      );
    } finally {
      file.dispose();
    }
  });
}

/** Build a minimal ID3v2.3 tag holding one unknown frame, prepended to MP3 audio. */
function buildV23TaggedMp3(audio: Uint8Array): Uint8Array {
  const body = new Uint8Array([0xaa, 0xbb, 0xcc]);
  // v2.3 frame: 4-byte ID + 4-byte PLAIN size (not syncsafe) + 2 flag bytes
  const frame = new Uint8Array(10 + body.length);
  frame.set(new TextEncoder().encode("NCON"), 0);
  new DataView(frame.buffer).setUint32(4, body.length, false);
  frame.set(body, 10);
  // v2.3 header: "ID3" 03 00 flags=0 + syncsafe tag size
  const tagSize = frame.length;
  const header = new Uint8Array([
    0x49,
    0x44,
    0x33,
    0x03,
    0x00,
    0x00,
    (tagSize >> 21) & 0x7f,
    (tagSize >> 14) & 0x7f,
    (tagSize >> 7) & 0x7f,
    tagSize & 0x7f,
  ]);
  const out = new Uint8Array(header.length + frame.length + audio.length);
  out.set(header, 0);
  out.set(frame, header.length);
  out.set(audio, header.length + frame.length);
  return out;
}

for (const backend of BACKENDS) {
  it(`[${backend}] SYTC write/read round-trip (unblocks taglib-hxq)`, async () => {
    const { taglib, file } = await openMp3(backend);
    // SYTC body: timestamp format 0x02 (ms), one tempo change: 120 BPM at 0 ms
    const sytc = new Uint8Array([0x02, 0x78, 0x00, 0x00, 0x00, 0x00]);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("SYTC", [sytc]);
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      const frames = reopened.getId3v2Frames("SYTC");
      expect(frames.length).toStrictEqual(1);
      expect([...frames[0].data]).toStrictEqual([...sytc]);
    } finally {
      reopened.dispose();
    }
  });
}

for (const backend of BACKENDS) {
  it(`[${backend}] raw TIT2 write is readable as title after save+reload`, async () => {
    const { taglib, file } = await openMp3(backend);
    // TIT2 body: encoding 0x03 (UTF-8) + text
    const body = new Uint8Array([
      0x03,
      ...new TextEncoder().encode("Raw Title"),
    ]);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("TIT2", [body]);
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      expect(reopened.tag().title).toStrictEqual("Raw Title");
    } finally {
      reopened.dispose();
    }
  });

  it(`[${backend}] raw COMM write survives save when the typed comment is empty (C1)`, async () => {
    const { taglib, file } = await openMp3(backend);
    // kiss-snippet.mp3 ships with comment == "" (no COMM frame), the exact
    // condition that let MPEG::File's default Duplicate sync clobber a raw
    // write via ID3v1<->ID3v2 comment mirroring before the C1 fix.
    // Body must be a syntactically valid COMM payload (encoding + 3-byte
    // language + description + \0 + text) — TagLib's frame factory
    // reconstructs a CommentsFrame from these bytes on reopen, so an
    // arbitrary/malformed body would legitimately reparse differently.
    const body = new Uint8Array([
      0x00,
      ...new TextEncoder().encode("eng"),
      0x00,
      ...new TextEncoder().encode("Raw Comment"),
    ]);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("COMM", [body]);
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      const frames = reopened.getId3v2Frames("COMM");
      expect(frames.length).toStrictEqual(1);
      expect([...frames[0].data]).toStrictEqual([...body]);
    } finally {
      reopened.dispose();
    }
  });
}

function decodeTit2Text(body: Uint8Array): string {
  const text = body.subarray(1);
  switch (body[0]) {
    case 0:
      return new TextDecoder("latin1").decode(text);
    case 1:
      if (text[0] === 0xff && text[1] === 0xfe)
        return new TextDecoder("utf-16le").decode(text.subarray(2));
      if (text[0] === 0xfe && text[1] === 0xff)
        return new TextDecoder("utf-16be").decode(text.subarray(2));
      return new TextDecoder("utf-16le").decode(text);
    case 2:
      return new TextDecoder("utf-16be").decode(text);
    default:
      return new TextDecoder("utf-8").decode(text);
  }
}

it("read-freshness for modeled IDs reports the live tag on both backends (spec caveat 3)", async () => {
  const results: Record<string, string> = {};
  for (const backend of BACKENDS) {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(new Uint8Array(await readFile(MP3_FIXTURE)));
    try {
      file.tag().setTitle("Pending Edit");
      // No save: the typed write lands in the live tag on both backends.
      const frames = file.getId3v2Frames("TIT2");
      expect(frames.length).toStrictEqual(1);
      results[backend] = decodeTit2Text(frames[0].data);
    } finally {
      file.dispose();
    }
  }
  // Both backends answer from the live tag: the pending mutation is visible.
  expect(results["emscripten"]).toStrictEqual("Pending Edit");
  expect(results["wasi"]).toStrictEqual("Pending Edit");
  // ...and the raw read cannot silently diverge between the backends.
  expect(results["wasi"]).toStrictEqual(results["emscripten"]);
});
