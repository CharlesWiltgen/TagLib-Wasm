/**
 * The WASI save wire is the computed per-owner structure diff.
 *
 * The structure handle holds every owner's current values beside the snapshot
 * it was loaded with; a save ships only the changed keys (`_owners`) — with
 * `[]` as the explicit clear — and never the remaining snapshot. These tests
 * drive the real structure handle over a stub WASI module that decodes the
 * outgoing MessagePack, so they assert the wire itself (not a mock of the
 * diff builder):
 *
 *  - only changed keys cross, with `[]` as the explicit clear;
 *  - alias spellings of an edited field are cleared too;
 *  - a failed write retains the diff and the retry replays it;
 *  - a successful save re-baselines, so the next save ships nothing;
 *  - a fresh load discards the pending diff;
 *  - `[""]` is a value and `[]` is the only clear;
 *  - clearing a numerator clears the sibling total.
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

  const wasi = {
    memory,
    malloc: (size: number) => allocate(size),
    free: () => {},
    tl_version: () => "test",
    tl_api_version: () => 3,
    tl_write_protocol: () => 5,
    tl_read_tags: (
      _path: number,
      _buf: number,
      _len: number,
      outSizePtr: number,
    ) => {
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
  };
}

function snapshotOf(fields: Record<string, unknown>): Uint8Array {
  return encodeMessagePack(fields);
}

/** A snapshot with the real read shape: owner descriptors + per-owner tags. */
function ownerSnapshotOf(tags: Record<string, string[]>): Uint8Array {
  return snapshotOf({
    _ownerInfo: [
      { name: "Primary", kind: "Primary", property: true, primary: true },
    ],
    _tags: { Primary: tags },
  });
}

function handleOf(mock: MockWasi) {
  const adapter = new WasiToTagLibAdapter(mock.wasi);
  const handle = adapter.createFileHandle();
  handle.loadFromBuffer(MP3_HEADER.slice());
  return handle;
}

function ownersOf(outgoing: Outgoing): unknown {
  if (!("_owners" in outgoing)) throw new Error("no _owners on the wire");
  return outgoing._owners;
}

describe("the WASI save wire is the computed structure diff", () => {
  it("ships only the changed keys, never the remaining snapshot", () => {
    const mock = mockWasi(
      snapshotOf({ title: "Read Title", artist: "Read Artist" }),
    );
    const handle = handleOf(mock);
    handle.setProperty("title", "Written");
    expect(handle.save()).toStrictEqual(true);

    expect(ownersOf(mock.writes[0])).toStrictEqual([
      {
        owner: "Primary",
        entries: [{ key: "TITLE", values: ["Written"] }],
      },
    ]);
    // The read snapshot never rides the wire.
    for (const key of ["TITLE", "title", "ARTIST", "artist"]) {
      expect(key in mock.writes[0]).toStrictEqual(false);
    }
  });

  it("ships an explicit empty list for a clear", () => {
    const mock = mockWasi(snapshotOf({ artist: "Read Artist" }));
    const handle = handleOf(mock);
    handle.setProperty("artist", "");
    expect(handle.save()).toStrictEqual(true);
    expect(ownersOf(mock.writes[0])).toStrictEqual([
      { owner: "Primary", entries: [{ key: "ARTIST", values: [] }] },
    ]);
  });

  it("clears the file's alias spellings of an edited field", () => {
    const mock = mockWasi(
      ownerSnapshotOf({ "ALBUM ARTIST": ["VA"], TITLE: ["Read Title"] }),
    );
    const handle = handleOf(mock);
    expect(handle.getProperties().ALBUMARTIST).toStrictEqual(["VA"]);
    handle.setProperties({ albumArtist: ["New VA"] });
    expect(handle.save()).toStrictEqual(true);
    // Both the spelling the file holds and the canonical one are diffed: the
    // alias is removed, the new value lands under the canonical key.
    expect(ownersOf(mock.writes[0])).toStrictEqual([
      {
        owner: "Primary",
        entries: [
          { key: "ALBUM ARTIST", values: [] },
          { key: "ALBUMARTIST", values: ["New VA"] },
        ],
      },
    ]);
  });

  it("keeps the wire diff out of the readable property surface", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Written");
    const properties = handle.getProperties();
    expect("_owners" in properties).toStrictEqual(false);
    expect(handle.getProperty("_owners")).toStrictEqual("");
  });

  it("a snapshot directive never collides with user metadata", () => {
    // A snapshot carrying the wire key must not expose it, and a legitimate
    // uppercase `_` property stays readable. The save's diff is built from
    // the edited structure, so the snapshot's `_owners` cannot be replayed as
    // the user's own key.
    const mock = mockWasi(
      snapshotOf({ _owners: ["user"], _FOO: "mine", title: "Read Title" }),
    );
    const handle = handleOf(mock);
    const properties = handle.getProperties();
    expect("_owners" in properties).toStrictEqual(false);
    expect(properties._FOO).toStrictEqual(["mine"]);

    handle.setProperty("title", "Written");
    expect(handle.save()).toStrictEqual(true);
    expect(ownersOf(mock.writes[0])).toStrictEqual([
      {
        owner: "Primary",
        entries: [{ key: "TITLE", values: ["Written"] }],
      },
    ]);
  });
});

describe("the pending structure diff lifecycle", () => {
  it("is retained on a failed write and replayed by the retry", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Kept");

    mock.failWrites(1);
    expect(handle.save()).toStrictEqual(false);
    expect(mock.writes).toHaveLength(0);

    expect(handle.save()).toStrictEqual(true);
    expect(ownersOf(mock.writes[0])).toStrictEqual([
      {
        owner: "Primary",
        entries: [{ key: "TITLE", values: ["Kept"] }],
      },
    ]);
  });

  it("is cleared by a successful save and not replayed by a second save", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Once");
    expect(handle.save()).toStrictEqual(true);

    expect(handle.save()).toStrictEqual(true);
    expect(mock.writes).toHaveLength(2);
    expect("_owners" in mock.writes[1]).toStrictEqual(false);
  });

  it("is not inherited across a fresh load", () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title" }));
    const handle = handleOf(mock);
    handle.setProperty("title", "Stale");
    handle.loadFromBuffer(MP3_HEADER.slice());

    expect(handle.save()).toStrictEqual(true);
    expect("_owners" in mock.writes[0]).toStrictEqual(false);
  });
});

describe("clear values on the wire", () => {
  it('keeps [""] as a value and [] as the only clear', () => {
    const mock = mockWasi(snapshotOf({ title: "Read Title", artist: "A" }));
    const handle = handleOf(mock);
    handle.setProperties({ title: [""], artist: [] });
    expect(handle.save()).toStrictEqual(true);
    expect(ownersOf(mock.writes[0])).toStrictEqual([
      {
        owner: "Primary",
        entries: [
          { key: "ARTIST", values: [] },
          { key: "TITLE", values: [""] },
        ],
      },
    ]);
  });

  it("clearing a numerator clears the sibling total", () => {
    const mock = mockWasi(
      ownerSnapshotOf({ TRACKNUMBER: ["3/12"], TRACKTOTAL: ["12"] }),
    );
    const handle = handleOf(mock);
    handle.setProperties({ totalTracks: ["12"] });
    handle.setTagData({ track: 0 });
    expect(handle.save()).toStrictEqual(true);
    // A family clear is diffed as both components removed.
    expect(ownersOf(mock.writes[0])).toStrictEqual([
      {
        owner: "Primary",
        entries: [
          { key: "TRACKNUMBER", values: [] },
          { key: "TRACKTOTAL", values: [] },
        ],
      },
    ]);
  });
});
