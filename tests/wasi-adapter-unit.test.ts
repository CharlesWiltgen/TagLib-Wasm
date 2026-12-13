import { describe, expect, it } from "vite-plus/test";
import { expectDefined, expectThrows } from "./_assert-helpers.ts";
import { WasiToTagLibAdapter } from "../src/runtime/wasi-adapter/index.ts";
import {
  readTagsFromWasm,
  writeTagsToWasm,
} from "../src/runtime/wasi-adapter/wasm-io.ts";
import { WasmMemoryError } from "../src/runtime/wasi-memory.ts";
import type { ExtendedTag } from "../src/types.ts";
import type { WasiModule } from "../src/runtime/wasi-adapter/types.ts";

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

  it("reloads from the WASI path the handle stored", () => {
    const mock = createMockWasiModule();
    // Bump allocator: the fixed-pointer stub would overwrite the path when
    // the arena allocates the out-size word right after it.
    let next = 2048;
    mock.malloc = (size: number) => {
      const ptr = next;
      next += size + 16;
      return ptr;
    };
    const paths: string[] = [];
    mock.tl_read_tags = (
      pathPtr: number,
      _bufPtr: number,
      _len: number,
      outSizePtr: number,
    ) => {
      const heap = new Uint8Array(mock.memory.buffer);
      const view = new DataView(mock.memory.buffer);
      let end = pathPtr;
      while (heap[end] !== 0) end++;
      paths.push(new TextDecoder().decode(heap.slice(pathPtr, end)));
      heap[4096] = 0x80; // empty msgpack map
      view.setUint32(outSizePtr, 1, true);
      return 4096;
    };
    const handle = new WasiToTagLibAdapter(mock).createFileHandle();
    expect(handle.loadFromPath?.("/C/Music/song.mp3")).toStrictEqual(true);
    // An in-place commit reloads the handle's own WASI-namespace spelling,
    // never the host path (review Important: `C:\Music\song.mp3` has no
    // meaning in the guest namespace).
    expect(handle.reloadFromCommitted?.()).toStrictEqual(true);
    expect(paths).toStrictEqual(["/C/Music/song.mp3", "/C/Music/song.mp3"]);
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

  it("should detect MP3 format from magic bytes", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    // MP3 magic: FF FB
    const mp3Data = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0, 0, 0]);
    fh.loadFromBuffer(mp3Data);
    expect(fh.getFormat()).toStrictEqual("MP3");
  });

  it("should detect FLAC format from magic bytes", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    // FLAC magic: 66 4C 61 43
    const flacData = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0, 0, 0]);
    fh.loadFromBuffer(flacData);
    expect(fh.getFormat()).toStrictEqual("FLAC");
  });

  it("should detect OGG format from magic bytes", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    // OGG magic: 4F 67 67 53
    const oggData = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0, 0, 0]);
    fh.loadFromBuffer(oggData);
    expect(fh.getFormat()).toStrictEqual("OGG");
  });

  // The magic-byte path (buffer mode with no container snapshot) tells the Ogg
  // flavours apart from the first page's payload signature; the stub above
  // returns an empty snapshot, so getFormat() here never sees a codec.
  for (const [codec, sig] of [
    ["OGG", [0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73, 0x00]], // \x01vorbis
    ["OggFLAC", [0x7f, 0x46, 0x4c, 0x41, 0x43, 0x01, 0x00, 0x00]], // \x7fFLAC
    ["SPEEX", [0x53, 0x70, 0x65, 0x65, 0x78, 0x20, 0x20, 0x20]], // "Speex   "
    ["OPUS", [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]], // "OpusHead"
  ] as const) {
    it(`should detect ${codec} from the first Ogg page's payload`, () => {
      const mock = createMockWasiModule();
      mock.tl_read_tags = stubTlReadTags(mock);

      const adapter = new WasiToTagLibAdapter(mock);
      const fh = adapter.createFileHandle();
      fh.loadFromBuffer(oggPageWithSignature(sig));
      expect(fh.getFormat()).toStrictEqual(codec);
    });
  }

  it("should detect MP4 by ftyp box", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    // ftyp magic at offset 4: 66 74 79 70
    const m4aData = new Uint8Array([0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0, 0]);
    fh.loadFromBuffer(m4aData);
    expect(fh.isMP4()).toStrictEqual(true);
  });

  it("should not be MP4 for non-MP4 data", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));
    expect(fh.isMP4()).toStrictEqual(false);
  });

  it("should manage tag properties", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperty("myKey", "myValue");
    expect(fh.getProperty("myKey")).toStrictEqual("myValue");
  });

  it("should convert numeric fields in setProperty()", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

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

    fh.removePictures();
    expect(fh.getPictures()).toStrictEqual([]);
  });

  it("should manage ratings", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setRatings([{ rating: 0.8, email: "test@test.com" }]);
    const ratings = fh.getRatings();
    expect(ratings.length).toStrictEqual(1);
    expect(ratings[0].rating).toStrictEqual(0.8);
    expect(ratings[0].email).toStrictEqual("test@test.com");
    expect(ratings[0].counter).toStrictEqual(0);
  });

  it("should throw after destroy", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setTagData({ title: "Test" });

    const props = fh.getProperties();
    expect(props["TITLE"]).toStrictEqual(["Test"]);
  });

  it("should return UPPERCASE ALBUMARTIST key", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTagsWithAudio(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperty("ACOUSTID_FINGERPRINT", "abc123");

    const props = fh.getProperties();
    expect(props["ACOUSTID_FINGERPRINT"]).toStrictEqual(["abc123"]);
  });

  it("should omit zero-value numeric fields", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ TITLE: ["New Title"] });
    expect(fh.getTagData().title).toStrictEqual("New Title");
  });

  it("should roundtrip through getProperties()", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ ALBUMARTIST: ["VA"] });
    expect(fh.getProperty("ALBUMARTIST")).toStrictEqual("VA");
    expect(fh.getProperties()["ALBUMARTIST"]).toStrictEqual(["VA"]);
  });

  it("should pass through unknown UPPERCASE keys for C++ write path", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ MYCUSTOMKEY: ["custom value"] });
    expect(fh.getProperty("MYCUSTOMKEY")).toStrictEqual("custom value");
  });

  it("should handle numeric value conversion for DATE", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    fh.loadFromBuffer(new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]));

    fh.setProperties({ DATE: ["2024"] });
    expect(fh.getTagData().year).toStrictEqual(2024);
  });

  it("should handle numeric value conversion for TRACKNUMBER", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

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
    mock.tl_read_tags = stubTlReadTags(mock);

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
  it("should detect WAV format from RIFF magic bytes", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    // RIFF magic: 0x52 0x49 0x46 0x46
    const wavData = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0, 0]);
    fh.loadFromBuffer(wavData);
    expect(fh.getFormat()).toStrictEqual("WAV");
  });

  it("should detect M4A format from ftyp magic bytes", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const adapter = new WasiToTagLibAdapter(mock);
    const fh = adapter.createFileHandle();
    // ftyp at offset 4: 0x66 0x74 0x79 0x70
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
    expect(fh.save()).toStrictEqual(false);
  });
});

describe("readTagsFromWasm", () => {
  it("should return msgpack data on success", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = stubTlReadTags(mock);

    const buffer = new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]);
    const result = readTagsFromWasm(mock, buffer);
    expect(result instanceof Uint8Array).toStrictEqual(true);
    expect(result.length).toStrictEqual(1);
    expect(result[0]).toStrictEqual(0x80); // empty msgpack map
  });

  it("should throw WasmMemoryError when tl_read_tags returns 0", () => {
    const mock = createMockWasiModule();
    mock.tl_read_tags = () => 0;
    mock.tl_get_last_error_code = () => 42;

    const buffer = new Uint8Array([0xff, 0xfb, 0, 0]);
    expectThrows(
      () => readTagsFromWasm(mock, buffer),
      WasmMemoryError,
      "error code 42",
    );
  });
});

describe("writeTagsToWasm", () => {
  it("should return modified buffer on success", () => {
    const mock = createMockWasiModule();
    const OUTPUT_PTR = 8192;
    const outputData = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0xaa]);

    mock.tl_write_tags = (
      _fd: number,
      _inputPtr: number,
      _inputSize: number,
      _tagPtr: number,
      _tagSize: number,
      outBufPtr: number,
      outSizePtr: number,
    ) => {
      const view = new DataView(mock.memory.buffer);
      const heap = new Uint8Array(mock.memory.buffer);
      heap.set(outputData, OUTPUT_PTR);
      view.setUint32(outBufPtr, OUTPUT_PTR, true);
      view.setUint32(outSizePtr, outputData.length, true);
      return 0; // success
    };

    const fileData = new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0]);
    const tagData: ExtendedTag = { title: ["Test"] };
    const result = writeTagsToWasm(mock, fileData, tagData);
    expectDefined(result);
    expect(result.length).toStrictEqual(outputData.length);
  });

  it("should return null when tl_write_tags returns non-zero", () => {
    const mock = createMockWasiModule();
    mock.tl_write_tags = () => 1; // failure

    const fileData = new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0]);
    const tagData: ExtendedTag = { title: ["Test"] };
    const result = writeTagsToWasm(mock, fileData, tagData);
    expect(result).toStrictEqual(null);
  });

  it("should return null when output buffer pointer is 0", () => {
    const mock = createMockWasiModule();
    mock.tl_write_tags = (
      _fd: number,
      _inputPtr: number,
      _inputSize: number,
      _tagPtr: number,
      _tagSize: number,
      outBufPtr: number,
      outSizePtr: number,
    ) => {
      const view = new DataView(mock.memory.buffer);
      view.setUint32(outBufPtr, 0, true); // null pointer
      view.setUint32(outSizePtr, 0, true);
      return 0;
    };

    const fileData = new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0]);
    const tagData: ExtendedTag = { title: ["Test"] };
    expect(writeTagsToWasm(mock, fileData, tagData)).toStrictEqual(null);
  });
});

// --- Test helpers ---

/**
 * A minimal first Ogg page (BOS flag, one segment) whose payload starts with
 * `sig`, padded one byte past the 37-byte floor `detectOggCodec` requires.
 */
function oggPageWithSignature(sig: readonly number[]): Uint8Array {
  const page = new Uint8Array(28 + sig.length + 1);
  page.set([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02], 0); // "OggS", version 0, BOS
  page[26] = 1; // one segment
  page[27] = sig.length + 1; // its length
  page.set(sig, 28);
  return page;
}

function createMockWasiModule(): WasiModule {
  const memory = new WebAssembly.Memory({ initial: 1 });
  return {
    memory,
    malloc: (size: number) => 1024,
    free: (_ptr: number) => {},
    tl_version: () => "2.1.0",
    tl_read_tags: () => 0,
    tl_write_tags: () => 0,
    tl_get_last_error_code: () => 0,
  } as unknown as WasiModule;
}

/**
 * Create a stub for tl_read_tags that writes a minimal valid msgpack response.
 * Matches the real C API: returns a pointer to msgpack data (non-zero = success),
 * writes size to *outPtr. Returns 0 (NULL) on failure.
 */
function stubTlReadTags(mock: WasiModule) {
  const DATA_PTR = 4096;
  return (
    _pathPtr: number,
    _bufPtr: number,
    _bufSize: number,
    outSizePtr: number,
  ) => {
    const heap = new Uint8Array(mock.memory.buffer);
    const view = new DataView(mock.memory.buffer);
    // Write empty msgpack map (0x80) at a fixed location
    heap[DATA_PTR] = 0x80;
    // Write size (1 byte) to the out_size pointer
    view.setUint32(outSizePtr, 1, true);
    // Return pointer to data (non-zero = success)
    return DATA_PTR;
  };
}

/**
 * Stub that returns msgpack with both tag and audio property data.
 * Map: { "title": "Test", "sampleRate": 44100 }
 */
function stubTlReadTagsWithAudio(mock: WasiModule) {
  const DATA_PTR = 4096;
  // Hand-encoded msgpack: fixmap(2), "title"->"Test", "sampleRate"->44100
  const msgpack = new Uint8Array([
    0x82, // fixmap with 2 entries
    0xa5,
    0x74,
    0x69,
    0x74,
    0x6c,
    0x65, // fixstr "title"
    0xa4,
    0x54,
    0x65,
    0x73,
    0x74, // fixstr "Test"
    0xaa,
    0x73,
    0x61,
    0x6d,
    0x70,
    0x6c,
    0x65,
    0x52,
    0x61,
    0x74,
    0x65, // fixstr "sampleRate"
    0xcd,
    0xac,
    0x44, // uint16 44100
  ]);
  return (
    _pathPtr: number,
    _bufPtr: number,
    _bufSize: number,
    outSizePtr: number,
  ) => {
    const heap = new Uint8Array(mock.memory.buffer);
    const view = new DataView(mock.memory.buffer);
    heap.set(msgpack, DATA_PTR);
    view.setUint32(outSizePtr, msgpack.length, true);
    return DATA_PTR;
  };
}
