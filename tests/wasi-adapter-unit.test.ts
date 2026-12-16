import { describe, expect, it } from "vite-plus/test";
import { decode, encode } from "@msgpack/msgpack";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectDefined,
  expectRejects,
  expectThrows,
} from "./_assert-helpers.ts";
import { WasiToTagLibAdapter } from "../src/runtime/wasi-adapter/index.ts";
import { readTagsFromWasm } from "./wasi-test-helpers.ts";
import { WasmMemoryError } from "../src/runtime/wasi-memory.ts";
import type { WasiModule } from "../src/runtime/wasi-adapter/types.ts";
import {
  asciiUpper,
  fromTagLibKey,
  toTagLibKey,
} from "../src/constants/properties.ts";
import { TagLib } from "../src/taglib.ts";
import { getBasicTagData } from "../src/runtime/wasi-adapter/property-surface.ts";
import { TEST_PICTURES } from "./test-utils.ts";

describe("Wasi live projection scalars", () => {
  it("reads basic tag scalars only from the native _tag map", () => {
    expect(
      getBasicTagData({
        title: "property-only",
        date: ["2020"],
        trackNumber: ["5"],
      }),
    ).toStrictEqual({
      title: "",
      artist: "",
      album: "",
      comment: "",
      genre: "",
      year: 0,
      track: 0,
    });
    expect(
      getBasicTagData({
        title: "property-only",
        _tag: {
          title: "native-title",
          artist: "native-artist",
          album: "native-album",
          comment: "native-comment",
          genre: "native-genre",
          year: 1999,
          track: 3,
        },
      }),
    ).toStrictEqual({
      title: "native-title",
      artist: "native-artist",
      album: "native-album",
      comment: "native-comment",
      genre: "native-genre",
      year: 1999,
      track: 3,
    });
  });
});

describe("WasiToTagLibAdapter", () => {
  it("should create adapter from mock WASI module", () => {
    const adapter = new WasiToTagLibAdapter(createMockWasiModule());
    expectDefined(adapter);
  });

  it("should expose Emscripten-compatible heap properties", () => {
    const adapter = new WasiToTagLibAdapter(createMockWasiModule());

    expectDefined(adapter.HEAP8);
    expectDefined(adapter.HEAP16);
    expectDefined(adapter.HEAPU8);
    expectDefined(adapter.HEAP32);
    expectDefined(adapter.HEAPU16);
    expectDefined(adapter.HEAPU32);
    expectDefined(adapter.HEAPF32);
    expectDefined(adapter.HEAPF64);
  });

  it("should resolve ready promise to self", async () => {
    const adapter = new WasiToTagLibAdapter(createMockWasiModule());
    const resolved = await adapter.ready;
    expect(resolved).toStrictEqual(adapter);
  });

  it("should delegate malloc to WASI module", () => {
    const calls: number[] = [];
    const mock = createMockWasiModule();
    mock.malloc = (size: number) => {
      calls.push(size);
      return 1024;
    };

    const adapter = new WasiToTagLibAdapter(mock);
    const ptr = adapter._malloc(64);
    expect(ptr).toStrictEqual(1024);
    expect(calls).toStrictEqual([64]);
  });

  it("should delegate free to WASI module", () => {
    const calls: number[] = [];
    const mock = createMockWasiModule();
    mock.free = (ptr: number) => {
      calls.push(ptr);
    };

    const adapter = new WasiToTagLibAdapter(mock);
    adapter._free(1024);
    expect(calls).toStrictEqual([1024]);
  });

  it("should implement realloc by allocating, copying, and freeing", () => {
    const mock = createMockWasiModule();
    const actions: string[] = [];
    mock.malloc = (size: number) => {
      actions.push(`malloc(${size})`);
      return 2048;
    };
    mock.free = (ptr: number) => {
      actions.push(`free(${ptr})`);
    };

    const adapter = new WasiToTagLibAdapter(mock);
    const newPtr = adapter._realloc(1024, 128);
    expect(newPtr).toStrictEqual(2048);
    expect(actions.includes("malloc(128)")).toStrictEqual(true);
    expect(actions.includes("free(1024)")).toStrictEqual(true);
  });

  it("should convert C string to JS string", () => {
    const mock = createMockWasiModule();
    const text = "Hello World";
    const encoded = new TextEncoder().encode(text);
    new Uint8Array(mock.memory.buffer).set(encoded, 100);
    new Uint8Array(mock.memory.buffer)[100 + encoded.length] = 0;

    const adapter = new WasiToTagLibAdapter(mock);
    expect(adapter.UTF8ToString(100)).toStrictEqual("Hello World");
  });

  it("should return empty string for null pointer", () => {
    const adapter = new WasiToTagLibAdapter(createMockWasiModule());
    expect(adapter.UTF8ToString(0)).toStrictEqual("");
  });

  it("should write JS string to C memory", () => {
    const mock = createMockWasiModule();
    const adapter = new WasiToTagLibAdapter(mock);
    const ptr = 200;
    const len = adapter.stringToUTF8("Hi", ptr, 10);

    const heap = new Uint8Array(mock.memory.buffer);
    expect(len).toStrictEqual(2);
    expect(heap[ptr]).toStrictEqual(72); // 'H'
    expect(heap[ptr + 1]).toStrictEqual(105); // 'i'
    expect(heap[ptr + 2]).toStrictEqual(0); // null terminator
  });

  it("should calculate UTF-8 byte length", () => {
    const adapter = new WasiToTagLibAdapter(createMockWasiModule());
    expect(adapter.lengthBytesUTF8("hello")).toStrictEqual(5);
    expect(adapter.lengthBytesUTF8("")).toStrictEqual(0);
  });

  it("should create file handle", () => {
    const mock = createMockWasiModule();
    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    expectDefined(fh);
  });

  it("should return version from WASI module", () => {
    const mock = createMockWasiModule();
    mock.tl_version = () => "2.1.0";
    const adapter = new WasiToTagLibAdapter(mock);
    expect(adapter.version()).toStrictEqual("2.1.0");
  });

  it("should throw for unsupported Emscripten functions", () => {
    const adapter = new WasiToTagLibAdapter(createMockWasiModule());

    expect(() => adapter.addFunction(() => {})).toThrow();
    expect(() => adapter.removeFunction(0)).toThrow();
    expect(() => {
      adapter.cwrap("fn", null, []);
    }).toThrow();
    expect(() => {
      adapter.ccall("fn", null, [], []);
    }).toThrow();
  });

  it("should throw when constructing FileHandle directly", () => {
    const adapter = new WasiToTagLibAdapter(createMockWasiModule());
    expect(() => new adapter.FileHandle()).toThrow();
  });
});

describe("WasiFileHandle", () => {
  it("should report not valid before loading", () => {
    const mock = createMockWasiModule();
    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    expect(fh.isValid()).toStrictEqual(false);
  });

  it("should return empty buffer before loading", () => {
    const mock = createMockWasiModule();
    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    expect(fh.getBuffer().length).toStrictEqual(0);
  });

  it("should return unknown format before loading", () => {
    const mock = createMockWasiModule();
    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    expect(fh.getFormat()).toStrictEqual("unknown");
  });

  it("should throw on loadFromPath", () => {
    const mock = createMockWasiModule();
    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    expect(() =>
      (fh as unknown as { loadFromPath(path: string): void }).loadFromPath(
        "/test.mp3",
      ),
    ).toThrow();
  });

  const FORMAT_FIXTURES = [
    { format: "MP3", bytes: [0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0, 0, 0] },
    { format: "FLAC", bytes: [0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0, 0, 0] },
    { format: "OGG", bytes: [0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0, 0, 0] },
    { format: "OggFLAC", bytes: [0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0, 0, 0] },
    { format: "SPEEX", bytes: [0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0, 0, 0] },
    { format: "OPUS", bytes: [0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0, 0, 0] },
  ] as const;
  for (const { format, bytes } of FORMAT_FIXTURES) {
    it(`reports ${format} from the native snapshot fileFormat`, () => {
      const mock = createMockWasiModule();
      seedLiveSnapshot(mock, { fileFormat: format });

      const adapter = new WasiToTagLibAdapter(mock);
      const fh = adapter.createFileHandle();
      fh.loadFromBuffer(new Uint8Array(bytes));
      expect(fh.getFormat()).toStrictEqual(format);
    });
  }

  it("should detect MP4 by ftyp box", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    // ftyp magic at offset 4: 66 74 79 70
    const m4aData = new Uint8Array([0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0, 0]);
    fh.loadFromBuffer(m4aData);
    expect(fh.isMP4()).toStrictEqual(true);
  });

  it("should not be MP4 for non-MP4 data", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));
    expect(fh.isMP4()).toStrictEqual(false);
  });

  it("should manage tag properties", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperty("myKey", "myValue");
    expect(fh.getProperty("myKey")).toStrictEqual("myValue");
  });

  it("should convert numeric fields in setProperty()", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperty("DATE", "2024");
    expect(fh.getTagData().year).toStrictEqual(2024);

    fh.setProperty("TRACKNUMBER", "7");
    expect(fh.getTagData().track).toStrictEqual(7);
  });

  it("should manage MP4 items via property interface", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setMP4Item("----:com.apple.iTunes:iTunNORM", "value");
    expect(fh.getMP4Item("----:com.apple.iTunes:iTunNORM")).toStrictEqual(
      "value",
    );

    fh.removeMP4Item("----:com.apple.iTunes:iTunNORM");
    expect(fh.getMP4Item("----:com.apple.iTunes:iTunNORM")).toStrictEqual("");
  });

  it("should manage pictures", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    expect(fh.getPictures()).toStrictEqual([]);

    const pic = {
      mimeType: "image/jpeg",
      data: new Uint8Array([1, 2]),
      type: 3,
    };
    fh.addPicture(pic);
    expect(fh.getPictures()).toStrictEqual([pic]);

    // Persistence is asserted against the real backend below: this fake's
    // tl_live_save never serializes or reparses, so a save assertion here
    // could not detect the channel being lost by a real save.
    fh.removePictures();
    expect(fh.getPictures()).toStrictEqual([]);
  });

  it("should manage ratings", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setRatings([{ rating: 0.8, email: "test@test.com" }]);
    const ratings = fh.getRatings();
    expect(ratings.length).toStrictEqual(1);
    expect(ratings[0].rating).toStrictEqual(0.8);
    expect(ratings[0].email).toStrictEqual("test@test.com");
    expect(ratings[0].counter).toStrictEqual(0);

    // Persistence is asserted against the real backend below (the fake's
    // tl_live_save never serializes or reparses).
  });

  it("should throw when the live buffer extraction fails", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);
    mock.tl_get_last_error_code = () => -3; // TL_ERROR_MEMORY_ALLOCATION
    mock.tl_live_buffer_ptr = () => 0;

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    // A null extraction is a native failure, not an empty file: returning []
    // let a save write zero bytes over an existing destination.
    expectThrows(() => fh.getBuffer(), WasmMemoryError, "error code -3");
  });

  it("should throw after destroy", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));
    fh.destroy();

    expect(() => fh.isValid()).toThrow();
    expect(() => fh.getFormat()).toThrow();
    expect(() => fh.getBuffer()).toThrow();
    expect(() => fh.save()).toThrow();
    expect(() => fh.getTagData()).toThrow();
    expect(() => fh.setTagData({ title: "x" })).toThrow();
  });

  it("should return tag data with getter/setter methods", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    const tag = fh.getTagData();
    expectDefined(tag);
    expect(typeof tag.title).toStrictEqual("string");

    fh.setTagData({ title: "Test Title" });
    expect(fh.getTagData().title).toStrictEqual("Test Title");
  });

  it("should return null audio properties when absent from data", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    const props = fh.getAudioProperties();
    expect(props).toStrictEqual(null);
  });
});

describe("WasiFileHandle.getProperties()", () => {
  it("should return UPPERCASE keys for tag fields", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setTagData({ title: "Test" });
    fh.setTagData({ artist: "Artist" });

    const props = fh.getProperties();
    expectDefined(props["TITLE"]);
    expectDefined(props["ARTIST"]);
    expect("title" in props).toStrictEqual(false);
    expect("artist" in props).toStrictEqual(false);
  });

  it("should return string array values", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setTagData({ title: "Test" });

    const props = fh.getProperties();
    expect(props["TITLE"]).toStrictEqual(["Test"]);
  });

  it("should return UPPERCASE ALBUMARTIST key", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperty("ALBUMARTIST", "Various Artists");

    const props = fh.getProperties();
    expect(props["ALBUMARTIST"]).toStrictEqual(["Various Artists"]);
    expect("albumArtist" in props).toStrictEqual(false);
  });

  it("should exclude audio property keys", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshotWithAudio(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    const props = fh.getProperties();
    expect("bitrate" in props).toStrictEqual(false);
    expect("sampleRate" in props).toStrictEqual(false);
    expect("channels" in props).toStrictEqual(false);
    expect("length" in props).toStrictEqual(false);
    expect("lengthMs" in props).toStrictEqual(false);
    // Tag data should still be present
    expectDefined(props["TITLE"]);
  });

  it("should pass through unknown UPPERCASE keys in getProperties()", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperty("ACOUSTID_FINGERPRINT", "abc123");

    const props = fh.getProperties();
    expect(props["ACOUSTID_FINGERPRINT"]).toStrictEqual(["abc123"]);
  });

  it("should omit zero-value numeric fields", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setTagData({ title: "Test" });
    // year and track default to 0 — should be omitted

    const props = fh.getProperties();
    expect("DATE" in props).toStrictEqual(false);
    expect("TRACKNUMBER" in props).toStrictEqual(false);
    expectDefined(props["TITLE"]);
  });
});

describe("WasiFileHandle.setProperties()", () => {
  it("should map UPPERCASE keys to camelCase in tagData", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ TITLE: ["New Title"] });
    expect(fh.getTagData().title).toStrictEqual("New Title");
  });

  it("should roundtrip through getProperties()", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ TITLE: ["New Title"], ARTIST: ["New Artist"] });
    const props = fh.getProperties();
    expect(props["TITLE"]).toStrictEqual(["New Title"]);
    expect(props["ARTIST"]).toStrictEqual(["New Artist"]);
  });

  it("should handle ALBUMARTIST mapping", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ ALBUMARTIST: ["VA"] });
    expect(fh.getProperty("ALBUMARTIST")).toStrictEqual("VA");
    expect(fh.getProperties()["ALBUMARTIST"]).toStrictEqual(["VA"]);
  });

  it("should pass through unknown UPPERCASE keys for C++ write path", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ MYCUSTOMKEY: ["custom value"] });
    expect(fh.getProperty("MYCUSTOMKEY")).toStrictEqual("custom value");
  });

  it("should handle numeric value conversion for DATE", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ DATE: ["2024"] });
    expect(fh.getTagData().year).toStrictEqual(2024);
  });

  it("should handle numeric value conversion for TRACKNUMBER", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ TRACKNUMBER: ["5"] });
    expect(fh.getTagData().track).toStrictEqual(5);
  });
});

describe("WasiFileHandle.removeMP4Item()", () => {
  it("should remove items using mapped key", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setMP4Item("TITLE", "test");
    expect(fh.getMP4Item("TITLE")).toStrictEqual("test");

    fh.removeMP4Item("TITLE");
    expect(fh.getMP4Item("TITLE")).toStrictEqual("");
  });

  it("should still remove custom keys directly", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setMP4Item("----:com.apple.iTunes:custom", "val");
    expect(fh.getMP4Item("----:com.apple.iTunes:custom")).toStrictEqual("val");

    fh.removeMP4Item("----:com.apple.iTunes:custom");
    expect(fh.getMP4Item("----:com.apple.iTunes:custom")).toStrictEqual("");
  });
});

describe("WasiFileHandle.getFormat() extended", () => {
  it("uses the native canonical fileFormat instead of sniffing bytes", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock, { fileFormat: "AAC" });

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    // ADTS magic would sniff as MP3 if the adapter looked at the bytes.
    fh.loadFromBuffer(new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0, 0, 0, 0]));
    expect(fh.getFormat()).toStrictEqual("AAC");
  });

  it("reports WAV from the native snapshot fileFormat", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock, { fileFormat: "WAV" });

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    const wavData = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0, 0]);
    fh.loadFromBuffer(wavData);
    expect(fh.getFormat()).toStrictEqual("WAV");
  });

  it("reports MP4 from the native snapshot fileFormat", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock, { fileFormat: "MP4" });

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    const m4aData = new Uint8Array([
      0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0, 0,
    ]);
    fh.loadFromBuffer(m4aData);
    expect(fh.getFormat()).toStrictEqual("MP4");
  });
});

describe("WasiFileHandle.save()", () => {
  it("should return false before loadFromBuffer()", () => {
    const mock = createMockWasiModule();
    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    expect(fh.save().status).toStrictEqual("failed");
  });
});

describe("readTagsFromWasm", () => {
  it("should return msgpack data on success", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);

    const buffer = new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]);
    const result = readTagsFromWasm(mock, buffer);
    expect(result instanceof Uint8Array).toStrictEqual(true);
    const decoded = decode(result) as Record<string, unknown>;
    expect(decoded).toStrictEqual({
      _tag: {
        title: "",
        artist: "",
        album: "",
        comment: "",
        genre: "",
        year: 0,
        track: 0,
      },
    });
  });

  it("should throw WasmMemoryError when the live state read returns 0", () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);
    mock.tl_live_get_state = () => 0;
    mock.tl_get_last_error_code = () => 42;

    const buffer = new Uint8Array([0xff, 0xfb, 0, 0]);
    expectThrows(
      () => readTagsFromWasm(mock, buffer),
      WasmMemoryError,
      "error code 42",
    );
  });
});

describe("WasiFileHandle real save round trip", () => {
  // The mock-based tests above cover the adapter projection, but their fake
  // never saves anything. These drive the real WASI backend and reopen the
  // saved bytes, so a picture/rating channel lost by the native save fails.
  const MP3 = "tests/test-files/mp3/kiss-snippet.mp3";

  it("pictures survive a real save and reopen", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
    const file = await taglib.open(new Uint8Array(await readFile(MP3)));
    let saved: Uint8Array;
    try {
      file.addPicture(TEST_PICTURES.frontCover);
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    try {
      expect(reopened.getPictures()).toStrictEqual([TEST_PICTURES.frontCover]);
    } finally {
      reopened.dispose();
    }
  });

  it("ratings survive a real save and reopen", async () => {
    const taglib = await TagLib.initialize({ forceWasmType: "wasi" });
    const file = await taglib.open(new Uint8Array(await readFile(MP3)));
    let saved: Uint8Array;
    try {
      file.setRatings([{ rating: 0.8, email: "test@test.com", counter: 7 }]);
      expect(file.save()).toStrictEqual(true);
      saved = file.getFileBuffer();
    } finally {
      file.dispose();
    }
    const reopened = await taglib.open(saved);
    try {
      expect(reopened.getRatings()).toStrictEqual([
        { rating: 0.8, email: "test@test.com", counter: 7 },
      ]);
    } finally {
      reopened.dispose();
    }
  });
});

// --- Test helpers ---

function scalarText(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length > 0 ? String(value[0] ?? "") : "";
  }
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? String(value)
    : "";
}

/** Supply the native `_tag` scalar map the live projection actually emits. */
function normalizeLiveSnapshot(
  snapshot: Record<string, unknown>,
): Record<string, unknown> {
  const current = snapshot._tag;
  const tag =
    current !== null && typeof current === "object"
      ? { ...(current as Record<string, unknown>) }
      : ({} as Record<string, unknown>);
  for (const field of ["title", "artist", "album", "comment", "genre"]) {
    if (typeof tag[field] !== "string")
      tag[field] = scalarText(snapshot[field]);
  }
  if (typeof tag.year !== "number") {
    const parsed = Number.parseInt(scalarText(snapshot.date), 10);
    tag.year =
      typeof snapshot.year === "number"
        ? snapshot.year
        : Number.isNaN(parsed)
          ? 0
          : parsed;
  }
  if (typeof tag.track !== "number") {
    const parsed = Number.parseInt(scalarText(snapshot.trackNumber), 10);
    tag.track =
      typeof snapshot.track === "number"
        ? snapshot.track
        : Number.isNaN(parsed)
          ? 0
          : parsed;
  }
  snapshot._tag = tag;
  delete snapshot.year;
  delete snapshot.track;
  return snapshot;
}

/**
 * Emulate the C++ PropertyMap merge in the fake live handle: a raw pair's
 * string wins and updates the native `_tag` scalar map; empty removes.
 */
function stageSnapshotProperties(
  snapshot: Record<string, unknown>,
  props: Record<string, string[]>,
): Record<string, unknown> {
  const next = { ...snapshot };
  const current = next._tag;
  const tag =
    current !== null && typeof current === "object"
      ? { ...(current as Record<string, unknown>) }
      : ({} as Record<string, unknown>);
  next._tag = tag;
  for (const [key, values] of Object.entries(props)) {
    const camelKey = fromTagLibKey(key);
    const numeric =
      camelKey === "date"
        ? "year"
        : camelKey === "trackNumber"
          ? "track"
          : undefined;
    const first = values[0] ?? "";
    if (numeric !== undefined) {
      if (values.length === 0 || first === "") {
        delete next[camelKey];
        tag[numeric] = 0;
        continue;
      }
      next[camelKey] = values;
      const parsed = Number.parseInt(first, 10);
      tag[numeric] = Number.isNaN(parsed) ? 0 : parsed;
      continue;
    }
    if (values.length === 0) {
      delete next[camelKey];
    } else {
      next[camelKey] = values;
    }
    if (camelKey in tag) {
      tag[camelKey] = values.length === 0 ? "" : String(values[0] ?? "");
    }
  }
  return next;
}

interface FakeLiveHandle {
  snapshot: Record<string, unknown>;
  buffer: Uint8Array;
}

const initialSnapshots = new WeakMap<WasiModule, Record<string, unknown>>();

function readCString(memory: WebAssembly.Memory, ptr: number): string {
  if (ptr === 0) return "";
  const view = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) end++;
  return new TextDecoder().decode(view.slice(ptr, end));
}

/** Write msgpack/binary bytes into the fake heap; returns the pointer. */
function writeOut(
  mock: WasiModule,
  bytes: Uint8Array,
  outSizePtr: number,
): number {
  const ptr = mock.malloc(Math.max(bytes.length, 1));
  new Uint8Array(mock.memory.buffer).set(bytes, ptr);
  new DataView(mock.memory.buffer).setUint32(outSizePtr, bytes.length, true);
  return ptr;
}

function applyAtomEdits(
  snapshot: Record<string, unknown>,
  edits: unknown,
): void {
  if (!Array.isArray(edits)) return;
  const items = {
    ...(snapshot._mp4Items as Record<string, unknown> | undefined),
  };
  const freeform = [
    ...((snapshot._mp4Freeform as
      | { mean: string; name: string; type: number; value: Uint8Array }[]
      | undefined) ?? []),
  ];
  for (const entry of edits) {
    if (!Array.isArray(entry)) continue;
    const [key, type, values] = entry as [string, number, Uint8Array[]];
    if (key.startsWith("----:")) {
      const last = key.lastIndexOf(":");
      const mean = key.slice(5, last);
      const name = key.slice(last + 1);
      const kept = freeform.filter(
        (item) => !(item.mean === mean && item.name === name),
      );
      for (const value of values) {
        kept.push({ mean, name, type, value });
      }
      freeform.length = 0;
      freeform.push(...kept);
    } else if (values.length === 0) {
      delete items[key];
    } else {
      items[key] = { value: new TextDecoder().decode(values[0]) };
    }
  }
  snapshot._mp4Items = items;
  snapshot._mp4Freeform = freeform;
}

function applyWriteMap(
  snapshot: Record<string, unknown>,
  data: Record<string, unknown>,
): void {
  const next = snapshot;
  for (const [key, value] of Object.entries(data)) {
    if (key === "_mp4AtomEdits") {
      applyAtomEdits(next, value);
    } else if (key === "_addPicture") {
      const existing: readonly unknown[] = Array.isArray(next.pictures)
        ? next.pictures
        : [];
      next.pictures = [...existing, value];
    } else if (
      key === "pictures" ||
      key === "ratings" ||
      key === "chapters" ||
      key === "synchronizedLyrics" ||
      key === "eventTimingCodes" ||
      key === "bextData" ||
      key === "ixml" ||
      key === "id3v2Frames" ||
      key === "_mp4ChapterStyle" ||
      key === "_stripId3"
    ) {
      // Structured channels only: property writes travel exclusively through
      // tl_live_set_properties (the plain PropertyMap patch).
      next[key] = value;
      if (key === "_stripId3") {
        next.id3Tags = { v1: false, v2: false };
      }
    }
  }
  for (const key of Object.keys(snapshot)) {
    if (!(key in next)) delete snapshot[key];
  }
  Object.assign(snapshot, next);
}

function createMockWasiModule(): WasiModule {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const handles = new Map<number, FakeLiveHandle>();
  let nextHandle = 1;
  let bump = 2048;
  const mock = {
    memory,
    malloc: (size: number) => {
      const needed = bump + Math.max(size, 1);
      if (needed > memory.buffer.byteLength) {
        memory.grow(Math.ceil((needed - memory.buffer.byteLength) / 65536));
      }
      const ptr = bump;
      bump += Math.max(size, 1);
      return ptr;
    },
    free: (_ptr: number) => {},
    tl_version: () => "2.1.0",
    tl_get_last_error_code: () => 0,
    tl_live_open_buffer: (bufPtr: number, len: number) => {
      const buffer = new Uint8Array(memory.buffer).slice(bufPtr, bufPtr + len);
      const id = nextHandle++;
      handles.set(id, {
        snapshot: normalizeLiveSnapshot(
          structuredClone(
            initialSnapshots.get(mock as unknown as WasiModule) ?? {},
          ),
        ),
        buffer,
      });
      return id;
    },
    tl_live_open_buffer_like: (bufPtr: number, len: number, like: number) =>
      handles.has(like) ? mock.tl_live_open_buffer(bufPtr, len) : 0,
    tl_live_open_window_like: (
      headPtr: number,
      headLen: number,
      tailPtr: number,
      tailLen: number,
      _totalSize: number,
      like: number,
    ) =>
      handles.has(like)
        ? mock.tl_live_open_window(headPtr, headLen, tailPtr, tailLen)
        : 0,
    tl_live_open_window: (
      headPtr: number,
      headLen: number,
      tailPtr: number,
      tailLen: number,
    ) => {
      const head = new Uint8Array(memory.buffer).slice(
        headPtr,
        headPtr + headLen,
      );
      const tail = new Uint8Array(memory.buffer).slice(
        tailPtr,
        tailPtr + tailLen,
      );
      const id = nextHandle++;
      handles.set(id, {
        snapshot: normalizeLiveSnapshot(
          structuredClone(
            initialSnapshots.get(mock as unknown as WasiModule) ?? {},
          ),
        ),
        buffer: new Uint8Array([...head, ...tail]),
      });
      return id;
    },
    tl_live_open_path: () => 0,
    tl_live_is_valid: (handle: number) => (handles.has(handle) ? 1 : 0),
    tl_live_is_mp4: (handle: number) => {
      const entry = handles.get(handle);
      if (entry?.snapshot.containerFormat === "MP4") return 1;
      const buffer = entry?.buffer;
      return buffer !== undefined &&
        buffer.length >= 8 &&
        buffer[4] === 0x66 &&
        buffer[5] === 0x74 &&
        buffer[6] === 0x79 &&
        buffer[7] === 0x70
        ? 1
        : 0;
    },
    tl_live_dispose: (handle: number) => {
      handles.delete(handle);
    },
    tl_live_handle_count: () => handles.size,
    tl_live_set_scalar: (
      handle: number,
      fieldPtr: number,
      valuePtr: number,
      valueLen: number,
    ) => {
      const entry = handles.get(handle);
      if (entry === undefined) return -1;
      const field = readCString(memory, fieldPtr);
      const text = new TextDecoder().decode(
        new Uint8Array(memory.buffer).slice(valuePtr, valuePtr + valueLen),
      );
      const current = entry.snapshot._tag;
      const tag =
        current !== null && typeof current === "object"
          ? { ...(current as Record<string, unknown>) }
          : ({} as Record<string, unknown>);
      entry.snapshot._tag = tag;
      if (field === "year" || field === "track") {
        tag[field] = Number(text) || 0;
        if (field === "year") {
          entry.snapshot.date = text === "" ? undefined : [text];
        } else {
          entry.snapshot.trackNumber = text === "" ? undefined : [text];
        }
      } else {
        entry.snapshot[field] = text;
        tag[field] = text;
      }
      return 0;
    },
    tl_live_get_state: (handle: number, outSizePtr: number) => {
      const entry = handles.get(handle);
      if (entry === undefined) return 0;
      return writeOut(
        mock as unknown as WasiModule,
        encode(entry.snapshot),
        outSizePtr,
      );
    },
    tl_live_last_write_accepted: () => 1,
    tl_live_apply_write: (handle: number, dataPtr: number, len: number) => {
      const entry = handles.get(handle);
      if (entry === undefined) return -1;
      const data = decode(
        new Uint8Array(memory.buffer).slice(dataPtr, dataPtr + len),
      ) as Record<string, unknown>;
      applyWriteMap(entry.snapshot, data);
      return 0;
    },
    tl_live_set_properties: (handle: number, dataPtr: number, len: number) => {
      const entry = handles.get(handle);
      if (entry === undefined) return -1;
      // A value is the values array, or {values, mp4Atom} naming the atom.
      const data = decode(
        new Uint8Array(memory.buffer).slice(dataPtr, dataPtr + len),
      ) as Record<string, string[] | { values: string[] }>;
      for (const [key, value] of Object.entries(data)) {
        const values = Array.isArray(value) ? value : value.values;
        if (values.length === 0) {
          const wireKey = asciiUpper(key);
          const matched = Object.keys(entry.snapshot).some(
            (stored) => toTagLibKey(stored) === wireKey,
          );
          if (!matched) continue;
        }
        entry.snapshot = stageSnapshotProperties(entry.snapshot, {
          [key]: values,
        });
      }
      return 0;
    },
    tl_live_get_id3v2_frames: (
      handle: number,
      _idPtr: number,
      outSizePtr: number,
    ) => {
      if (!handles.has(handle)) return 0;
      return writeOut(mock as unknown as WasiModule, encode([]), outSizePtr);
    },
    tl_live_strip_id3: (handle: number) => {
      const entry = handles.get(handle);
      if (entry === undefined) return -1;
      entry.snapshot.id3Tags = { v1: false, v2: false };
      return 0;
    },
    tl_live_save: () => 0,
    tl_live_buffer_size: (handle: number) =>
      handles.get(handle)?.buffer.length ?? 0,
    tl_live_buffer_ptr: (handle: number) => {
      const entry = handles.get(handle);
      if (entry === undefined || entry.buffer.length === 0) return 0;
      const ptr = mock.malloc(entry.buffer.length);
      new Uint8Array(memory.buffer).set(entry.buffer, ptr);
      return ptr;
    },
  };
  return mock as unknown as WasiModule;
}

/** The live open seeds its read projection from this snapshot. */
function seedLiveSnapshot(
  mock: WasiModule,
  snapshot: Record<string, unknown> = {},
) {
  initialSnapshots.set(mock, snapshot);
}

/** Seed the live projection with a tag and an audio property. */
function seedLiveSnapshotWithAudio(mock: WasiModule) {
  seedLiveSnapshot(mock, { title: "Test", sampleRate: 44100 });
}

describe("partial replay projection failure", () => {
  it("releases the fresh native handle and returns to the live-handle baseline", async () => {
    const mock = createMockWasiModule();
    seedLiveSnapshot(mock);
    const originalGetState = mock.tl_live_get_state.bind(mock);
    let projectionCalls = 0;
    mock.tl_live_get_state = (handle, outSizePtr) => {
      projectionCalls += 1;
      if (projectionCalls > 1) throw new Error("projection decode failed");
      return originalGetState(handle, outSizePtr);
    };
    const adapter = new WasiToTagLibAdapter(mock);
    Object.assign(adapter, { isWasi: true });
    const taglib = new TagLib(adapter);
    const bytes = new Uint8Array(
      await readFile("tests/test-files/mp3/kiss-snippet.mp3"),
    );
    const dir = await mkdtemp(join(tmpdir(), "taglib-thin13-replay-"));
    try {
      const source = new File([bytes], "src.mp3");
      const file = await taglib.open(source, {
        partial: true,
        maxHeaderSize: 4096,
        maxFooterSize: 1024,
      });
      try {
        expect(mock.tl_live_handle_count()).toStrictEqual(1);
        const target = join(dir, "out.mp3");
        await expectRejects(
          () => file.saveToFile(target),
          Error,
          "projection decode failed",
        );
        expect(
          mock.tl_live_handle_count(),
          "failed replay acquisition must not retain a native handle",
        ).toStrictEqual(1);
      } finally {
        file.dispose();
      }
      expect(mock.tl_live_handle_count()).toStrictEqual(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
