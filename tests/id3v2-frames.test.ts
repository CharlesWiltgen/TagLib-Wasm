/**
 * @fileoverview Raw ID3v2 frame API tests (taglib-b67).
 *
 * Public-API parity scenarios on both backends.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { encode } from "@msgpack/msgpack";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectThrows } from "./_assert-helpers.ts";
import type { ExtendedTag } from "../src/types/tags.ts";
import type { RawId3v2Frame } from "../src/wasm.ts";
import { WasmArena, type WasmExports } from "../src/runtime/wasi-memory.ts";
import type { WasiModule } from "../src/runtime/wasi-adapter/types.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import type { Id3v2Frame } from "../src/index.ts";

const MP3_FIXTURE = "tests/test-files/mp3/kiss-snippet.mp3";
const FLAC_FIXTURE = "tests/test-files/flac/kiss-snippet.flac";
const OGG_FIXTURE = "tests/test-files/ogg/kiss-snippet.ogg";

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

  // Main's wasm-io case seeded the raw frame in one save and wrote the typed
  // title in a later session; the frame must survive a fresh handle too.
  it(`[${backend}] an unrelated typed write preserves a raw frame already on disk`, async () => {
    const { taglib, file } = await openMp3(backend);
    let seeded: Uint8Array;
    try {
      file.setId3v2Frames("NCON", [new Uint8Array([9, 9, 9])]);
      file.save();
      seeded = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const editor = await taglib.open(seeded);
    let out: Uint8Array;
    try {
      editor.tag().setTitle("New Title");
      editor.save();
      out = editor.getFileBuffer();
    } finally {
      editor.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      expect(
        reopened.getId3v2Frames("NCON").map((f) => [...f.data]),
      ).toStrictEqual([[9, 9, 9]]);
      expect(reopened.tag().title).toStrictEqual("New Title");
    } finally {
      reopened.dispose();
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

  it(`[${backend}] the id filter returns only frames with that ID`, async () => {
    const { file } = await openMp3(backend);
    try {
      file.tag().setTitle("T");
      file.tag().setArtist("A");
      file.save();
      const frames = file.getId3v2Frames("TPE1");
      expect(frames.map((f) => f.id)).toStrictEqual(["TPE1"]);
    } finally {
      file.dispose();
    }
  });

  // The wasm-io boundary matched a short filter against nothing; the public
  // API rejects it before the native read can over-read a 4-byte ID.
  it(`[${backend}] a filter shorter than four characters is rejected`, async () => {
    const { file } = await openMp3(backend);
    try {
      file.tag().setTitle("T");
      file.save();
      expectThrows(() => file.getId3v2Frames("TP"), "INVALID_ARGUMENT");
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] two TXXX frames round-trip byte-identically`, async () => {
    const { taglib, file } = await openMp3(backend);
    const body1 = new Uint8Array([0x03, 0x41, 0x00, 0x42]); // enc, "A", 0, "B"
    const body2 = new Uint8Array([0x03, 0x58, 0x00, 0x59, 0x5a]);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("TXXX", [body1, body2]);
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      expect(
        reopened.getId3v2Frames("TXXX").map((f) => [...f.data]),
      ).toStrictEqual([[...body1], [...body2]]);
    } finally {
      reopened.dispose();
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
        "INVALID_ARGUMENT",
      );
      expectThrows(() => file.getId3v2Frames("toolong"), "INVALID_ARGUMENT");
      expectThrows(
        () => file.setId3v2Frames("PRIV", [new Uint8Array(0)]),
        "INVALID_ARGUMENT",
      );
    } finally {
      file.dispose();
    }
  });

  // The raw frame API covers every format with an ID3v2 tag (FLAC included);
  // a format without one throws.
  it(`[${backend}] a format without ID3v2 throws UNSUPPORTED_OPERATION`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const file = await taglib.open(new Uint8Array(await readFile(OGG_FIXTURE)));
    try {
      expectThrows(() => file.getId3v2Frames(), "UNSUPPORTED_OPERATION");
      expectThrows(
        () => file.setId3v2Frames("RGAD", [new Uint8Array([1])]),
        "UNSUPPORTED_OPERATION",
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

  // Main pinned "raw wins": TagLib's setTextFrame() wrote into the raw
  // UnknownFrame and the typed write was silently lost (retired in slice 0c
  // as a main-model artifact). The live handle applies writes in order.
  for (const [label, write] of [
    ["typed setter", (file: AudioFile) => file.tag().setTitle("Typed Last")],
    [
      "property write",
      (file: AudioFile) => file.setProperties({ TITLE: ["Typed Last"] }),
    ],
  ] as const) {
    it(`[${backend}] a ${label} after a raw write to the same ID wins`, async () => {
      const { taglib, file } = await openMp3(backend);
      let out: Uint8Array;
      try {
        file.setId3v2Frames("TIT2", [utf8TextFrame("Raw First")]);
        write(file);
        file.save();
        out = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await taglib.open(out);
      try {
        expect(reopened.tag().title).toStrictEqual("Typed Last");
        expect(reopened.getId3v2Frames("TIT2").length).toStrictEqual(1);
      } finally {
        reopened.dispose();
      }
    });
  }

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

  it(`[${backend}] unrelated raw write does not disable ID3v1 title sync`, async () => {
    const { taglib, file } = await openMp3(backend);
    let out: Uint8Array;
    try {
      file.tag().setTitle("Sync Check");
      file.setId3v2Frames("PRIV", [new Uint8Array([1, 2, 3])]);
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    let v1Only: Uint8Array;
    try {
      reopened.stripId3Tags({ v1: false, v2: true });
      reopened.save();
      v1Only = reopened.getFileBuffer();
    } finally {
      reopened.dispose();
    }
    const v1File = await taglib.open(v1Only);
    try {
      expect(v1File.tag().title).toStrictEqual("Sync Check");
    } finally {
      v1File.dispose();
    }
  });

  it(`[${backend}] removing all raw mapped frames restores ID3v1 sync`, async () => {
    const { taglib, file } = await openMp3(backend);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("TIT2", [new Uint8Array([0x03, 0x58])]);
      file.removeId3v2Frames("TIT2");
      file.tag().setTitle("Restored Sync");
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    let v1Only: Uint8Array;
    try {
      reopened.stripId3Tags({ v1: false, v2: true });
      reopened.save();
      v1Only = reopened.getFileBuffer();
    } finally {
      reopened.dispose();
    }
    const v1File = await taglib.open(v1Only);
    try {
      expect(v1File.tag().title).toStrictEqual("Restored Sync");
    } finally {
      v1File.dispose();
    }
  });

  it(`[${backend}] v2.3-sourced unknown frame survives load (implementation-phase pin)`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    // Strip any existing tag first: use a tagless fixture as the audio body.
    const audio = new Uint8Array(
      await readFile("tests/test-files/mp3/bitrate-mode/no-xing.mp3"),
    );
    const file = await taglib.open(buildV23TaggedMp3(audio));
    try {
      const frames = file.getId3v2Frames("NCON");
      // EXPECTED: TagLib's v2.3→v2.4 in-memory conversion preserves unknown
      // frames as UnknownFrame. If this fails, TagLib DROPS unconvertible
      // v2.3 unknown frames: flip the assertion to pin the drop
      // (expect(frames.length).toStrictEqual(0)) AND add the caveat to the docs task.
      expect(frames.length).toStrictEqual(1);
      expect([...frames[0].data]).toStrictEqual([0xaa, 0xbb, 0xcc]);
    } finally {
      file.dispose();
    }
  });

  it(`[${backend}] frame body bytes round-trip (property)`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const buffer = new Uint8Array(await readFile(MP3_FIXTURE));
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 1, maxLength: 2048 }),
        async (body) => {
          const file = await taglib.open(buffer);
          let out: Uint8Array;
          try {
            file.setId3v2Frames("XXXX", [body]);
            file.save();
            out = file.getFileBuffer();
          } finally {
            file.dispose();
          }
          const reopened = await taglib.open(out);
          try {
            const frames = reopened.getId3v2Frames("XXXX");
            return (
              frames.length === 1 &&
              frames[0].data.length === body.length &&
              frames[0].data.every((b, i) => b === body[i])
            );
          } finally {
            reopened.dispose();
          }
        },
      ),
      // 40 runs/backend: each run is a full wasm save+parse cycle (~10ms);
      // data integrity here is byte-copying, not algorithmic, so the
      // 1000-run tier for pure-JS roundtrips would buy nothing but time.
      { numRuns: 40 },
    );
  });
}

// Spec test item "flags read from a frame with flags set": hand-build a
// v2.4 tag whose frame carries the tag-alter-preservation status flag
// (0x40 in header byte 8 — safe: unlike compression/grouping bits it does
// not change the body layout).
function buildV24FlaggedMp3(audio: Uint8Array): Uint8Array {
  const body = new Uint8Array([0x01, 0x02, 0x03]);
  const frame = new Uint8Array(10 + body.length);
  frame.set(new TextEncoder().encode("NCON"), 0);
  frame.set(
    [
      (body.length >> 21) & 0x7f,
      (body.length >> 14) & 0x7f,
      (body.length >> 7) & 0x7f,
      body.length & 0x7f,
    ],
    4,
  ); // v2.4 syncsafe frame size
  frame[8] = 0x40; // status flags: tag-alter-preservation
  frame[9] = 0x00;
  frame.set(body, 10);
  const tagSize = frame.length;
  const header = new Uint8Array([
    0x49,
    0x44,
    0x33,
    0x04,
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
  // TagLib structural limitation, not a bug of the Wasm bridge: Frame::Header::render() in
  // lib/taglib/taglib/mpeg/id3v2/id3v2frame.cpp hardcodes blank flag bytes
  // ("just blank for the moment", per TagLib's own comment) whenever a frame
  // is re-rendered, so header flags read from disk can never survive through
  // to the msgpack boundary on either backend. `flags?` stays in the public
  // `Id3v2Frame` type for forward-compat (a future TagLib fix or a bridge that
  // reads flags pre-render would populate it) but is currently never set.
  it(`[${backend}] frame header flags are not surfaced (TagLib blanks flags at render)`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType: backend });
    const audio = new Uint8Array(
      await readFile("tests/test-files/mp3/bitrate-mode/no-xing.mp3"),
    );
    const file = await taglib.open(buildV24FlaggedMp3(audio));
    try {
      const frames = file.getId3v2Frames("NCON");
      expect(frames.length).toStrictEqual(1);
      expect(frames[0].flags).toStrictEqual(undefined);
    } finally {
      file.dispose();
    }
  });
}

it("[wasi] staged raw frames survive save-as reconstruct (extra-state registry)", async () => {
  const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
  const dir = await mkdtemp(join(tmpdir(), "taglib-id3v2-"));
  try {
    const src = `${dir}/src.mp3`;
    const dst = `${dir}/dst.mp3`;
    await copyFile(MP3_FIXTURE, src);
    const body = new Uint8Array([0x51, 0x52]);
    const file = await taglib.open(src); // path mode on WASI
    try {
      file.setId3v2Frames("RGAD", [body]);
      await file.saveToFile(dst); // save-as → saveViaFreshHandle reconstruct
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(dst);
    try {
      const frames = reopened.getId3v2Frames("RGAD");
      expect(frames.length).toStrictEqual(1);
      expect([...frames[0].data]).toStrictEqual([...body]);
    } finally {
      reopened.dispose();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// C2: same registry survival scenario as above, but on Emscripten with an
// explicitly partial-loaded source. Before the fix, wrapEmbindHandle had no
// getStagedId3v2Frames, so the "id3v2Frames" EXTRA_FIELDS entry silently
// no-op'd on saveViaFreshHandle's partial-load reconstruct path, dropping
// the raw write.
it("[emscripten] staged raw frames survive a partial-load save-as reconstruct (C2)", async () => {
  const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
  const dir = await mkdtemp(join(tmpdir(), "taglib-id3v2-"));
  try {
    const dst = `${dir}/dst.mp3`;
    const body = new Uint8Array([0x61, 0x62]);
    const file = await taglib.open(MP3_FIXTURE, {
      partial: true,
      maxHeaderSize: 4096,
      maxFooterSize: 1024,
    });
    try {
      file.setId3v2Frames("RGAD", [body]);
      await file.saveToFile(dst); // save-as → saveViaFreshHandle reconstruct
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(dst);
    try {
      const frames = reopened.getId3v2Frames("RGAD");
      expect(frames.length).toStrictEqual(1);
      expect([...frames[0].data]).toStrictEqual([...body]);
    } finally {
      reopened.dispose();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Backend-divergence pin for spec Semantics caveat 3: raw reads of a
// modeled ID after a pending typed edit differ by backend (ADR-001 class).
// Decode a TIT2 body's text portion (skip the 1-byte text-encoding marker).
// The fixture's persisted title and the pending edit below are both plain
// ASCII, so a Latin1/UTF-8 decode is unambiguous either way.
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

const withoutId3v2 = (bytes: Buffer) =>
  bytes.subarray(
    10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]),
  );
const latin = (text: string) => Buffer.from(text, "latin1");
const wide = (text: string) => Buffer.from(text, "utf16le");
/** Frames that TagLib does not read in full. */
const ODD_FRAMES: Record<string, [id: string, body: Buffer]> = {
  "a web address in UTF-16": [
    "WXXX",
    Buffer.concat([latin("\x01\xff\xfed\0\0\0\xff\xfe"), wide("http://a.b")]),
  ],
  "a web address behind a NUL": ["WOAF", latin("http://a\0http://b")],
  "a comment with text behind a NUL": ["COMM", latin("\0engd\0one\0two")],
  "lyrics with text behind a NUL": ["USLT", latin("\0engd\0one\0two")],
  "a file with names without a byte order mark": [
    "GEOB",
    Buffer.concat([latin("\x01a/b\0"), wide("f\0d\0"), latin("DATA")]),
  ],
  "synchronized lyrics without a byte order mark": [
    "SYLT",
    Buffer.concat([
      latin("\x01eng\x02\x01\xff\xfed\0\0\0"),
      wide("la\0"),
      latin("\0\0\0\x09"),
    ]),
  ],
  "an owner without a byte order mark": [
    "OWNE",
    Buffer.concat([latin("\x01USD1\x0020200101"), wide("shop")]),
  ],
  "a long play count": ["POPM", latin("a@b\0\xc8\0\0\0\x01\x02\x03")],
};

for (const backend of BACKENDS) {
  describe(`[${backend}] a raw frame keeps all of its content (taglib-mfmy.167)`, () => {
    for (const [what, [id, body]] of Object.entries(ODD_FRAMES)) {
      it(what, async () => {
        const taglib = await TagLib.initialize({ forceWasmType: backend });
        const own = new Uint8Array(body);
        const bodies = (file: AudioFile) =>
          file.getId3v2Frames(id).map((frame) => frame.data);
        const saved = async (
          bytes: Uint8Array,
          edit: (file: AudioFile) => void,
          id3v2Version: 3 | 4,
        ) => {
          using file = await taglib.open(bytes);
          edit(file);
          file.save({ id3v2Version });
          return file.getFileBuffer();
        };
        const source = new Uint8Array(await readFile(MP3_FIXTURE));
        for (const version of [3, 4] as const) {
          const set = await saved(
            source,
            (file) => {
              file.setId3v2Frames(id, [own]);
              expect(bodies(file), "right after the call").toStrictEqual([own]);
            },
            version,
          );
          // Given back as it was read, and saved as the other version.
          const again = await saved(
            set,
            (file) => {
              expect(bodies(file), `ID3v2.${version}`).toStrictEqual([own]);
              file.setId3v2Frames(id, bodies(file));
              file.tag().setTitle("New");
            },
            version === 3 ? 4 : 3,
          );
          using file = await taglib.open(again);
          expect(bodies(file), "after another save").toStrictEqual([own]);
        }
      });
    }

    it("also when the file stores it unsynchronised", async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      const [id, body] = ODD_FRAMES["a web address in UTF-16"];
      // A zero stands behind each 0xFF that a player could take for audio.
      const stored = Buffer.from(
        [...body].flatMap((byte) => (byte === 0xff ? [byte, 0] : [byte])),
      );
      const size = (length: number) => [0, 0, 0, length];
      const source = Buffer.concat([
        latin("ID3\x04\0\0"),
        Buffer.from(size(stored.length + 10)),
        latin(id),
        Buffer.from([...size(stored.length), 0, 2]),
        stored,
        withoutId3v2(await readFile(MP3_FIXTURE)),
      ]);
      const own = [new Uint8Array(body)];
      using file = await taglib.open(new Uint8Array(source));
      const read = file.getId3v2Frames(id).map((frame) => frame.data);
      file.tag().setTitle("New");
      file.save({ id3v2Version: 3 });
      using saved = await taglib.open(file.getFileBuffer());
      expect([
        read,
        saved.getId3v2Frames(id).map((frame) => frame.data),
      ]).toStrictEqual([own, own]);
    });

    // Says that the frame does not outlive its value. It passed before the fix too.
    it("until its value is edited", async () => {
      const taglib = await TagLib.initialize({ forceWasmType: backend });
      using file = await taglib.open(
        new Uint8Array(await readFile(MP3_FIXTURE)),
      );
      file.removeId3v2Frames("COMM");
      file.setId3v2Frames("COMM", [new Uint8Array(latin("\0eng\0one\0two"))]);
      expect(file.tag().comment).toBe("one");
      file.tag().setComment("new");
      file.save();
      using reopened = await taglib.open(file.getFileBuffer());
      expect([
        reopened.tag().comment,
        reopened
          .getId3v2Frames("COMM")
          .map(({ data }) => Buffer.from(data).includes("two")),
      ]).toStrictEqual(["new", [false]]);
    });
  });
}
