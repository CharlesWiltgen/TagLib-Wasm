/**
 * Write-intent Task 8: the WASI wire and lifecycle of the pending delta.
 *
 * The public save ships `_delta` — the written values only — and never the
 * remaining snapshot. These tests drive the real HandleState over a stub WASI
 * module that decodes the outgoing MessagePack, so they assert the wire itself
 * (not a mock of the builder):
 *
 *  - only written keys cross, with `[]` as the explicit clear;
 *  - alias spellings of an edited field are cleared too;
 *  - the pending delta is retained on a failed write and replayed on retry;
 *  - it is cleared by a successful save and by a fresh load;
 *  - a post-write reload failure is atomic: the committed mutations are never
 *    replayed by the next save.
 */

import { describe, expect, it } from "vite-plus/test";
import { WasiToTagLibAdapter } from "../src/runtime/wasi-adapter/index.ts";
import type { WasiModule } from "../src/runtime/wasi-adapter/types.ts";
import { encodeMessagePack } from "../src/msgpack/encoder.ts";
import { decodeMessagePack } from "../src/msgpack/decoder.ts";

type Outgoing = Record<string, unknown>;

interface MockWasi {
  wasi: WasiModule;
  /** Every `tl_write_tags` payload, decoded. */
  writes: Outgoing[];
  /** Fail the next N writes (then succeed). */
  failWrites(count: number): void;
  /** Fail reads once the (n+1)-th read is requested. */
  failReadsAfterFirstWrite(): void;
  /** Fail the next N reads (then succeed). */
  failNextReads(count: number): void;
}

const MP3_HEADER = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0]);

/**
 * A WASI stub that answers `tl_read_tags` from a MessagePack snapshot and
 * records every decoded `tl_write_tags` map. Memory is a bump allocator; the
 * test never frees, so a fixed 64 KiB page is enough for these payloads.
 */
function mockWasi(snapshot: Uint8Array): MockWasi {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const heap = () => new Uint8Array(memory.buffer);
  const view = () => new DataView(memory.buffer);
  let next = 1024;
  const allocate = (size: number): number => {
    const ptr = next;
    next += Math.max(size, 1) + 16;
    if (next >= memory.buffer.byteLength) throw new Error("mock OOM");
    return ptr;
  };
  const writes: Outgoing[] = [];
  let failingWrites = 0;
  let failNextReads = 0;
  let failReads = 0;
  let sawWrite = false;

  const wasi = {
    memory,
    malloc: (size: number) => allocate(size),
    free: () => {},
    tl_version: () => "test",
    tl_api_version: () => 3,
    tl_write_protocol: () => 3,
    tl_read_tags: (
      _path: number,
      _buf: number,
      _len: number,
      outSizePtr: number,
    ) => {
      if (failReads > 0) {
        failReads--;
        return 0;
      }
      if (sawWrite && failNextReads > 0) {
        failNextReads--;
        return 0;
      }
      const ptr = allocate(snapshot.length);
      heap().set(snapshot, ptr);
      view().setUint32(outSizePtr, snapshot.length, true);
      return ptr;
    },
    tl_read_id3v2_frames: () => 0,
    tl_write_tags: (
      _path: number,
      inputPtr: number,
      inputSize: number,
      tagPtr: number,
      tagSize: number,
      outBufPtr: number,
      outSizePtr: number,
    ) => {
      if (failingWrites > 0) {
        failingWrites--;
        return -5;
      }
      const payload = heap().slice(tagPtr, tagPtr + tagSize);
      writes.push(decodeMessagePack<Outgoing>(payload));
      sawWrite = true;
      const ptr = allocate(inputSize);
      heap().set(heap().slice(inputPtr, inputPtr + inputSize), ptr);
      view().setUint32(outBufPtr, ptr, true);
      view().setUint32(outSizePtr, inputSize, true);
      return 0;
    },
    tl_get_last_error: () => 0,
    tl_get_last_error_code: () => 0,
    tl_clear_error: () => {},
    tl_detect_format: () => 0,
    hostPathFor: () => undefined,
  } as unknown as WasiModule;

  return {
    wasi,
    writes,
    failWrites: (count) => {
      failingWrites = count;
    },
    failReadsAfterFirstWrite: () => {
      failNextReads = 1;
    },
    failNextReads: (count) => {
      failReads = count;
    },
  };
}

function snapshotOf(fields: Record<string, unknown>): Uint8Array {
  return encodeMessagePack(fields);
}

function handleOf(mock: MockWasi) {
  const adapter = new WasiToTagLibAdapter(mock.wasi);
  const handle = adapter.createFileHandle();
  handle.loadFromBuffer(MP3_HEADER.slice());
  return handle;
}

function deltaOf(outgoing: Outgoing): unknown[] {
  const delta = outgoing._delta;
  if (!Array.isArray(delta)) throw new Error("no _delta on the wire");
  return delta;
}

describe("the WASI save wire is a delta", () => {
  it("ships only the written keys, never the remaining snapshot", () => {
    const mock = mockWasi(
      snapshotOf({ title: "Read Title", artist: "Read Artist" }),
    );
    const handle = handleOf(mock);
    handle.setProperty("title", "Written");
    expect(handle.save()).toStrictEqual(true);

    const outgoing = mock.writes[0];
    expect(deltaOf(outgoing)).toStrictEqual([
      { key: "TITLE", values: ["Written"], remove: false },
    ]);
    // The read snapshot never rides the wire.
    expect("TITLE" in outgoing).toStrictEqual(false);
    expect("title" in outgoing).toStrictEqual(false);
    expect("ARTIST" in outgoing).toStrictEqual(false);
    expect("artist" in outgoing).toStrictEqual(false);
  });

  it("ships an explicit empty list for a clear", () => {
    const mock = mockWasi(snapshotOf({ artist: "Read Artist" }));
    const handle = handleOf(mock);
    handle.setProperty("artist", "");
    expect(handle.save()).toStrictEqual(true);
    expect(deltaOf(mock.writes[0])).toStrictEqual([
      { key: "ARTIST", values: [], remove: true },
    ]);
  });

  it("clears the file's alias spellings of an edited field", () => {
    const mock = mockWasi(snapshotOf({ "ALBUM ARTIST": "VA" }));
    const handle = handleOf(mock);
    handle.setProperties({ albumArtist: ["New VA"] });
    expect(handle.save()).toStrictEqual(true);
    expect(deltaOf(mock.writes[0])).toStrictEqual([
      { key: "ALBUMARTIST", values: ["New VA"], remove: false },
      { key: "ALBUM ARTIST", values: [], remove: true },
    ]);
  });

  it("keeps _delta out of the readable property surface", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Written");
    const properties = handle.getProperties();
    expect("_delta" in properties).toStrictEqual(false);
    expect(handle.getProperty("_delta")).toStrictEqual("");
  });

  it("a staged directive never collides with user metadata", () => {
    // A snapshot carrying the wire directive must not expose it, and a
    // legitimate uppercase `_` property must stay readable. The save's delta
    // is built only from the caller's writes, so the snapshot's `_delta`
    // cannot be replayed as the user's own key.
    const mock = mockWasi(
      snapshotOf({ _delta: ["user"], _FOO: "mine", title: "Read Title" }),
    );
    const handle = handleOf(mock);
    const properties = handle.getProperties();
    expect("_delta" in properties).toStrictEqual(false);
    expect(properties._FOO).toStrictEqual(["mine"]);

    handle.setProperty("title", "Written");
    expect(handle.save()).toStrictEqual(true);
    expect(deltaOf(mock.writes[0])).toStrictEqual([
      { key: "TITLE", values: ["Written"], remove: false },
    ]);
  });
});

describe("the pending delta lifecycle", () => {
  it("is retained on a failed write and replayed by the retry", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Kept");

    mock.failWrites(1);
    expect(handle.save()).toStrictEqual(false);
    expect(mock.writes).toHaveLength(0);

    expect(handle.save()).toStrictEqual(true);
    expect(deltaOf(mock.writes[0])).toStrictEqual([
      { key: "TITLE", values: ["Kept"], remove: false },
    ]);
  });

  it("is cleared by a successful save and not replayed by a second save", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Once");
    expect(handle.save()).toStrictEqual(true);

    expect(handle.save()).toStrictEqual(true);
    expect(mock.writes).toHaveLength(2);
    expect("_delta" in mock.writes[1]).toStrictEqual(false);
  });

  it("is not inherited across a fresh load", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Stale");
    handle.loadFromBuffer(MP3_HEADER.slice());

    expect(handle.save()).toStrictEqual(true);
    expect("_delta" in mock.writes[0]).toStrictEqual(false);
  });

  // Review Critical: the EXTERNAL commit path (save-to-file in place) adopts
  // the destination with loadFromBuffer/loadFromPath. A decode failure after
  // the destination committed must settle the pending state, not leave it
  // replayable.
  it("settles the pending delta when an external load fails to decode", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Committed");

    mock.failNextReads(1);
    expect(() => handle.loadFromBuffer(MP3_HEADER.slice())).toThrow();

    expect(handle.save()).toStrictEqual(true);
    expect(mock.writes).toHaveLength(1);
    expect(
      "_delta" in mock.writes[0],
      "the committed edit is not replayed",
    ).toStrictEqual(false);
  });

  it("is committed, not replayed, when the post-write reload fails", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Committed");

    mock.failReadsAfterFirstWrite();
    expect(() => handle.save()).toThrow();

    // The write landed; the follow-up reload failure burned the pending state.
    expect(mock.writes).toHaveLength(1);
    expect(deltaOf(mock.writes[0])).toStrictEqual([
      { key: "TITLE", values: ["Committed"], remove: false },
    ]);

    expect(handle.save()).toStrictEqual(true);
    expect(mock.writes).toHaveLength(2);
    expect("_delta" in mock.writes[1]).toStrictEqual(false);
  });

  // A path-mode save holds no bytes, so the path itself is the committed
  // output. A reload failure must preserve it as the next save's baseline and
  // invalidate the stale read projection instead of serving it.
  it("a path-mode commit survives a failed reload as the committed path", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const adapter = new WasiToTagLibAdapter(mock.wasi);
    const handle = adapter.createFileHandle();
    expect(handle.loadFromPath?.("/Music/song.mp3")).toStrictEqual(true);
    handle.setProperty("title", "Committed");

    mock.failReadsAfterFirstWrite();
    expect(() => handle.save()).toThrow();

    expect(mock.writes).toHaveLength(1);
    expect(
      handle.lastCommittedPath?.(),
      "the native write landed on the stored path",
    ).toStrictEqual("/Music/song.mp3");
    expect(
      () => handle.getProperties(),
      "the pre-commit snapshot is invalidated, not served",
    ).toThrow(/reopen/);

    expect(handle.save()).toStrictEqual(true);
    expect(mock.writes).toHaveLength(2);
    expect("_delta" in mock.writes[1]).toStrictEqual(false);
  });
});

describe("numeric mirror clears on the wire", () => {
  it('keeps [""] as a value and [] as the only clear', () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperties({ title: [""], artist: [] });
    expect(handle.save()).toStrictEqual(true);
    expect(deltaOf(mock.writes[0])).toStrictEqual([
      { key: "TITLE", values: [""], remove: false },
      { key: "ARTIST", values: [], remove: true },
    ]);
  });

  it("clears a pending total when the numerator is cleared", () => {
    const mock = mockWasi(snapshotOf({ trackNumber: "3/12" }));
    const handle = handleOf(mock);
    handle.setProperties({ totalTracks: ["12"] });
    handle.setTagData({ track: 0 });
    expect(handle.save()).toStrictEqual(true);
    // Rev 3 wire shape: typed pair entries, one per non-absent slot, with the
    // family-local operation `seq`. A family clear encodes BOTH components as
    // remove:true at the same seq (no `key` entries).
    const delta = deltaOf(mock.writes[0]);
    expect(delta).toStrictEqual([
      { family: "track", slot: "number", values: [], remove: true, seq: 2 },
      { family: "track", slot: "total", values: [], remove: true, seq: 2 },
    ]);
  });
});
