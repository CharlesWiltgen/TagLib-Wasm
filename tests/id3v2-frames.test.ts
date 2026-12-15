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

  it(`[${backend}] raw TIT2 write is readable as title after save+reload (spec caveat 1)`, async () => {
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

  // I3: "raw and typed writes compose last-write-wins" is FALSE for
  // raw-then-typed on the same ID. tag.title = "..." calls
  // ID3v2::Tag::setTextFrame(), which does front()->setText() on the existing
  // frame object — a no-op on the raw UnknownFrame — so the typed write is
  // silently discarded and the raw bytes persist through save+reload.
  it(`[${backend}] raw-then-typed write to the same ID: raw wins (I3 spec amendment)`, async () => {
    const { taglib, file } = await openMp3(backend);
    const body = new Uint8Array([
      0x03,
      ...new TextEncoder().encode("Raw Wins"),
    ]);
    let out: Uint8Array;
    try {
      file.setId3v2Frames("TIT2", [body]);
      file.tag().setTitle("Typed Loses");
      file.save();
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      expect(reopened.tag().title).toStrictEqual("Raw Wins");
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

  it(`[${backend}] unrelated raw write does not disable ID3v1 title sync`, async () => {
    const { taglib, file } = await openMp3(backend);
    let seeded: Uint8Array;
    try {
      // Seed the sync value through the raw ID3v2 API, never a typed setter:
      // MPEG::File::read() always creates ID3v1 in the tag union
      // (mpegfile.cpp:509-512), so a typed write populates the ID3v1 object
      // directly and the trailing block can appear even when Duplicate never
      // ran. The raw mapped write suppresses Duplicate, leaving the value
      // only in ID3v2.
      file.setId3v2Frames("TIT2", [utf8TextFrame("Sync Check")]);
      expect(file.save()).toStrictEqual(true);
      seeded = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      trailingId3v1(seeded),
      "precondition: the seed exists only in ID3v2 (no ID3v1 block yet)",
    ).toBeUndefined();

    const reopened = await taglib.open(seeded);
    let out: Uint8Array;
    try {
      expect(reopened.tag().title).toStrictEqual("Sync Check");
      reopened.setId3v2Frames("PRIV", [new Uint8Array([1, 2, 3])]);
      expect(reopened.save()).toStrictEqual(true);
      out = reopened.getFileBuffer();
    } finally {
      reopened.dispose();
    }
    // No typed title write touched the ID3v1 tag object on this handle, so
    // the title can reach the trailing block only through the Duplicate pass.
    const v1 = trailingId3v1(out);
    expect(v1, "the Duplicate pass created the ID3v1 block").toBeDefined();
    expect(id3v1Text(v1, 3, 30)).toStrictEqual("Sync Check");
  });

  it(`[${backend}] a successful save retires raw-frame suppression for later saves`, async () => {
    const { taglib, file } = await openMp3(backend);
    let out: Uint8Array;
    try {
      // The first save reparses the written bytes, so the raw TIT2 is now a
      // normal typed frame of the live handle. A later unrelated raw write
      // must not inherit its Duplicate suppression.
      file.setId3v2Frames("TIT2", [utf8TextFrame("Sync Check")]);
      expect(file.save()).toStrictEqual(true);
      expect(file.getId3v2Frames("TIT2").length).toStrictEqual(1);
      file.setId3v2Frames("PRIV", [new Uint8Array([1, 2, 3])]);
      expect(file.save()).toStrictEqual(true);
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const v1 = trailingId3v1(out);
    expect(
      v1,
      "the second save's Duplicate pass must run after the first save settled",
    ).toBeDefined();
    expect(id3v1Text(v1, 3, 30)).toStrictEqual("Sync Check");
  });

  it(`[${backend}] removing all raw mapped frames restores ID3v1 sync`, async () => {
    const { taglib, file } = await openMp3(backend);
    let seeded: Uint8Array;
    try {
      // Seed the value in ID3v2 only (see the previous test): the raw write
      // suppresses Duplicate, so the save cannot have created ID3v1.
      file.setId3v2Frames("TIT2", [utf8TextFrame("Restored Sync")]);
      expect(file.save()).toStrictEqual(true);
      seeded = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    expect(
      trailingId3v1(seeded),
      "precondition: the seed exists only in ID3v2 (no ID3v1 block yet)",
    ).toBeUndefined();

    const reopened = await taglib.open(seeded);
    let out: Uint8Array;
    try {
      // Stage then remove a DIFFERENT mapped ID. If the removal fails to
      // retire the raw-frame suppression, this save skips Duplicate and the
      // seeded title never reaches ID3v1.
      reopened.setId3v2Frames("TPE1", [utf8TextFrame("Raw Artist")]);
      reopened.removeId3v2Frames("TPE1");
      expect(reopened.save()).toStrictEqual(true);
      out = reopened.getFileBuffer();
    } finally {
      reopened.dispose();
    }
    const v1 = trailingId3v1(out);
    expect(
      v1,
      "a removal retires the raw-frame suppression; Duplicate must run",
    ).toBeDefined();
    expect(id3v1Text(v1, 3, 30)).toStrictEqual("Restored Sync");
  });

  it(`[${backend}] a typed title written after a raw removal survives a later raw write`, async () => {
    const { taglib, file } = await openMp3(backend);
    let out: Uint8Array;
    try {
      file.removeId3v2Frames("TIT2");
      file.tag().setTitle("Replacement");
      // A later raw write must apply ONLY itself: replaying the staged TIT2
      // removal here deleted the title the caller just wrote.
      file.setId3v2Frames("NCON", [new Uint8Array([0x01])]);
      expect(file.getId3v2Frames("TIT2").length).toStrictEqual(1);
      expect(file.save()).toStrictEqual(true);
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      expect(reopened.tag().title).toStrictEqual("Replacement");
    } finally {
      reopened.dispose();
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
  // TagLib structural limitation, not a shim bug: Frame::Header::render() in
  // lib/taglib/taglib/mpeg/id3v2/id3v2frame.cpp hardcodes blank flag bytes
  // ("just blank for the moment", per TagLib's own comment) whenever a frame
  // is re-rendered, so header flags read from disk can never survive through
  // to the msgpack boundary on either backend. `flags?` stays in the public
  // `Id3v2Frame` type for forward-compat (a future TagLib fix or a shim that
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

// A raw frame write lives on the live object, so a WASI save-as (which saves
// that same object into detached private bytes) must carry it unchanged.
it("[wasi] raw frames survive a save-as", async () => {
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
      await file.saveToFile(dst); // save-as: detach + the same live save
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

// C2: a raw frame written on a partially loaded handle must survive the
// in-place windowed save. The live object owns the write, and only bytes are
// spliced around the opaque middle, so the frame lands in the edited head.
it("[emscripten] raw frames survive an in-place partial save (C2)", async () => {
  const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
  const dir = await mkdtemp(join(tmpdir(), "taglib-id3v2-"));
  try {
    const src = `${dir}/src.mp3`;
    await copyFile(MP3_FIXTURE, src);
    const body = new Uint8Array([0x61, 0x62]);
    const file = await taglib.open(src, {
      partial: true,
      maxHeaderSize: 4096,
      maxFooterSize: 1024,
    });
    try {
      file.setId3v2Frames("RGAD", [body]);
      await file.saveToFile();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(src);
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

// Spec Semantics caveat 3: raw reads of a modeled ID must report the live
// tag, not the bytes last saved. Both backends now hold the parsed TagLib
// file, so a pending typed edit is visible on both and they must agree.
// Decode a TIT2 body's text portion per its encoding byte: the fixture is
// ID3v2.3 (no UTF-8 encoding), so a typed write renders UTF-16 there, while
// a v2.4 tag renders UTF-8. The assertion is about the text, not the
// encoding — the encoding contract is pinned by the TCON test.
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

it("raw TIT2 survives a typed clear and typed property write until removed", async () => {
  for (const backend of BACKENDS) {
    const { taglib, file } = await openMp3(backend);
    const body = utf8TextFrame("Raw Keep");
    let out: Uint8Array;
    try {
      file.setId3v2Frames("TIT2", [body]);
      file.tag().setTitle("");
      file.setProperties({ TITLE: ["Typed Loses"] });
      const live = file.getId3v2Frames("TIT2");
      expect(
        live.length,
        `${backend}: typed writes changed the raw frame set`,
      ).toStrictEqual(1);
      expect([...live[0].data], `${backend}: raw body`).toStrictEqual([
        ...body,
      ]);
      expect(file.save(), `${backend}: save`).toStrictEqual(true);
      out = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(out);
    try {
      const frames = reopened.getId3v2Frames("TIT2");
      expect(frames.length).toStrictEqual(1);
      expect([...frames[0].data]).toStrictEqual([...body]);
      expect(reopened.tag().title).toStrictEqual("Raw Keep");
    } finally {
      reopened.dispose();
    }
  }
});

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
