/**
 * @fileoverview ASF unknown-attribute support (taglib-984r).
 *
 * ASF::Tag::setProperties returns untranslated keys as ignoredProps (never
 * written) and properties() reports untranslated attributes as unsupported
 * data (never surfaced) — so ReplayGain/ITUNESADVISORY/R128 on WMA were
 * silently dropped, and the WASI same-handle read echoed the write back
 * (optimistic cache). The Wasm bridge now writes ignored keys as real ASF
 * attributes and reports unsupported ones on read.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const SILENCE_WMA = resolve(
  import.meta.dirname,
  "../lib/taglib/tests/data/silence-1.wma",
);
const HEADER_EXTENSION_GUID = "b503bf5f2ea9cf118ee300c00c205365";
const METADATA_LIBRARY_GUID = "941c23449894d149a1411d134e457054";
const METADATA_GUID = "eacbf8c5af5b77488467aa8c44fa4cca";
const EXTENDED_CONTENT_DESCRIPTION_GUID = "40a4d0d207e3d21197f000a0c95ea850";

function u16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, true);
  return out;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

function hexBytes(hex: string): Uint8Array {
  return new Uint8Array(
    hex.match(/.{2}/g)?.map((byte) => Number.parseInt(byte, 16)) ?? [],
  );
}

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** UTF-16LE with the trailing NUL used by ASF Unicode attributes. */
function asfUtf16(value: string): Uint8Array {
  const out = new Uint8Array(value.length * 2 + 2);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out[2 * i] = code & 0xff;
    out[2 * i + 1] = code >>> 8;
  }
  return out;
}

function asfAttribute(
  name: string,
  value: string,
  language: number,
  stream: number,
): Uint8Array {
  const nameData = asfUtf16(name);
  const valueData = asfUtf16(value);
  // Metadata Library Object attribute (kind 2).
  return cat(
    u16(language),
    u16(stream),
    u16(nameData.length),
    u16(0), // UnicodeType
    u32(valueData.length),
    nameData,
    valueData,
  );
}

/**
 * Seed WMA with a Metadata Library Object carrying stream/language-scoped
 * attributes: two identical WM/Composer values with different selectors and a
 * localized WM/Genre.
 */
async function wmaWithLibraryAttributes(
  attrs: Uint8Array[],
): Promise<Uint8Array> {
  const base = new Uint8Array(await readFile(FIXTURE_PATH.wma));
  const view = new DataView(base.buffer, base.byteOffset, base.byteLength);
  const headerSize = Number(view.getBigUint64(16, true));
  const count = view.getUint32(24, true);
  let offset = 30;
  let extensionOffset = -1;
  let extensionSize = 0;
  for (let i = 0; i < count; i++) {
    const guid = Array.from(base.subarray(offset, offset + 16))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const size = Number(view.getBigUint64(offset + 16, true));
    if (guid === HEADER_EXTENSION_GUID) {
      extensionOffset = offset;
      extensionSize = size;
      break;
    }
    offset += size;
  }
  if (extensionOffset < 0) throw new Error("no ASF header extension");

  const libraryData = cat(u16(attrs.length), ...attrs);
  const library = cat(
    hexBytes(METADATA_LIBRARY_GUID),
    u64(24 + libraryData.length),
    libraryData,
  );
  const reserved = base.subarray(extensionOffset + 24, extensionOffset + 42);
  const extensionData = cat(reserved, u32(library.length), library);
  const newExtension = cat(
    base.subarray(extensionOffset, extensionOffset + 16),
    u64(24 + extensionData.length),
    extensionData,
  );
  const delta = newExtension.length - extensionSize;
  const out = cat(
    base.subarray(0, extensionOffset),
    newExtension,
    base.subarray(extensionOffset + extensionSize),
  );
  new DataView(out.buffer, out.byteOffset, out.byteLength).setBigUint64(
    16,
    BigInt(headerSize + delta),
    true,
  );
  return out;
}

/**
 * Seed WMA with a Metadata Library Object carrying stream/language-scoped
 * attributes: two identical WM/Composer values with different selectors and a
 * localized WM/Genre.
 */
function wmaWithScopedAttributes(): Promise<Uint8Array> {
  return wmaWithLibraryAttributes([
    asfAttribute("WM/Composer", "Alice", 0x0409, 1),
    asfAttribute("WM/Composer", "Alice", 0x040c, 2),
    asfAttribute("WM/Genre", "Rock", 0x0407, 0),
  ]);
}

interface ParsedAsfAttribute {
  name: string;
  value: string;
  language: number;
  stream: number;
}

function readAsfUtf16(
  bytes: Uint8Array,
  start: number,
  length: number,
): string {
  let end = start + length;
  while (end - start >= 2 && bytes[end - 1] === 0 && bytes[end - 2] === 0) {
    end -= 2;
  }
  let text = "";
  for (let i = start; i + 1 < end; i += 2) {
    text += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
  }
  return text;
}

/** Read ASF attributes physically, including their language/stream selectors. */
function parseAsfAttributes(bytes: Uint8Array): ParsedAsfAttribute[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = Number(view.getBigUint64(16, true));
  const count = view.getUint32(24, true);
  const out: ParsedAsfAttribute[] = [];

  const parseAttributes = (start: number, end: number, kind: 0 | 1 | 2) => {
    let p = start;
    const attrCount = view.getUint16(p, true);
    p += 2;
    for (let i = 0; i < attrCount && p < end; i++) {
      let language = 0;
      let stream = 0;
      if (kind === 2) {
        language = view.getUint16(p, true);
        stream = view.getUint16(p + 2, true);
        p += 4;
      } else if (kind === 1) {
        // Metadata Object: reserved word, then the stream word
        // (pinned asfattribute.cpp:188-197).
        stream = view.getUint16(p + 2, true);
        p += 4;
      }
      if (kind === 0) {
        const nameLength = view.getUint16(p, true);
        p += 2;
        const name = readAsfUtf16(bytes, p, nameLength);
        p += nameLength;
        const type = view.getUint16(p, true);
        const valueSize = view.getUint16(p + 2, true);
        p += 4;
        if (type === 0) {
          out.push({
            name,
            value: readAsfUtf16(bytes, p, valueSize),
            language,
            stream,
          });
        }
        p += valueSize;
      } else {
        const nameLength = view.getUint16(p, true);
        const type = view.getUint16(p + 2, true);
        const valueSize = view.getUint32(p + 4, true);
        p += 8;
        const name = readAsfUtf16(bytes, p, nameLength);
        p += nameLength;
        if (type === 0) {
          out.push({
            name,
            value: readAsfUtf16(bytes, p, valueSize),
            language,
            stream,
          });
        }
        p += valueSize;
      }
    }
  };

  let offset = 30;
  for (let i = 0; i < count; i++) {
    const guid = Array.from(bytes.subarray(offset, offset + 16))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const size = Number(view.getBigUint64(offset + 16, true));
    if (guid === EXTENDED_CONTENT_DESCRIPTION_GUID) {
      parseAttributes(offset + 24, offset + size, 0);
    } else if (guid === HEADER_EXTENSION_GUID) {
      const dataStart = offset + 46;
      const dataSize = view.getUint32(offset + 42, true);
      let p = dataStart;
      while (p + 24 <= dataStart + dataSize) {
        const childGuid = Array.from(bytes.subarray(p, p + 16))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const childSize = Number(view.getBigUint64(p + 16, true));
        if (childGuid === METADATA_LIBRARY_GUID) {
          parseAttributes(p + 24, p + childSize, 2);
        } else if (childGuid === METADATA_GUID) {
          parseAttributes(p + 24, p + childSize, 1);
        }
        p += childSize;
      }
    }
    offset += size;
    if (offset >= headerSize) break;
  }
  return out;
}

function scopedAttributes(attrs: ParsedAsfAttribute[], name: string): string[] {
  return attrs
    .filter((attr) => attr.name.toUpperCase() === name)
    .map((attr) => `${attr.value}|${attr.language}|${attr.stream}`)
    .sort();
}

/** The physical attributes for \a name in file order (unsorted). */
function orderedAttributes(
  attrs: ParsedAsfAttribute[],
  name: string,
): string[] {
  return attrs
    .filter((attr) => attr.name.toUpperCase() === name)
    .map((attr) => `${attr.value}|${attr.language}|${attr.stream}`);
}

const BACKENDS = ["wasi", "emscripten"] as const;
const OTHER: Record<string, "wasi" | "emscripten"> = {
  wasi: "emscripten",
  emscripten: "wasi",
};

async function roundTrip(
  writeBackend: "wasi" | "emscripten",
  props: Record<string, string[]>,
): Promise<{
  readBack: Record<string, string[]>;
  sameHandle: Record<string, string[]>;
}> {
  const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
  const tl = await TagLib.initialize({ forceWasmType: writeBackend });
  const file = await tl.open(new Uint8Array(src));
  file.setProperties({ ...props });
  file.save();
  const buf = file.getFileBuffer();
  const sameHandle = file.properties() as Record<string, string[]>;
  file.dispose();

  const tlR = await TagLib.initialize({ forceWasmType: OTHER[writeBackend] });
  const reopened = await tlR.open(buf);
  const readBack = reopened.properties() as Record<string, string[]>;
  reopened.dispose();
  return { readBack, sameHandle };
}

describe("ASF unknown attributes (taglib-984r)", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] unknown attributes round-trip to disk and read truthfully`, async () => {
      const props = {
        replayGainTrackGain: ["-3.00 dB"],
        "X-CUSTOM-TAG": ["1"],
        "X-CUSTOM-ATTRIBUTE": ["custom-value"],
      };
      const { readBack, sameHandle } = await roundTrip(backend, props);

      // Disk truth (read by the OTHER backend): nothing dropped.
      expect(readBack.replayGainTrackGain).toStrictEqual(["-3.00 dB"]);
      expect(readBack["X-CUSTOM-TAG"]).toStrictEqual(["1"]);
      expect(readBack["X-CUSTOM-ATTRIBUTE"]).toStrictEqual(["custom-value"]);

      // Same-handle read (WASI cache echo) must agree with disk.
      expect(sameHandle.replayGainTrackGain).toStrictEqual(["-3.00 dB"]);
      expect(sameHandle["X-CUSTOM-TAG"]).toStrictEqual(["1"]);
    });

    it(`[${backend}] multi-value unknown attribute keeps order across a save`, async () => {
      const { readBack } = await roundTrip(backend, {
        "X-CUSTOM-TAG": ["a", "b", "c"],
      });
      expect(readBack["X-CUSTOM-TAG"]).toStrictEqual(["a", "b", "c"]);
    });

    it(`[${backend}] unknown attribute removal via empty list`, async () => {
      const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      file.setProperties({ "X-CUSTOM-TAG": ["1"] });
      file.save();
      const withAttr = file.getFileBuffer();
      file.dispose();

      const tl2 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file2 = await tl2.open(withAttr);
      file2.setProperties({ "X-CUSTOM-TAG": [] });
      file2.save();
      const cleared = file2.getFileBuffer();
      file2.dispose();

      const tl3 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file3 = await tl3.open(cleared);
      const props = file3.properties() as Record<string, string[]>;
      file3.dispose();
      expect(props["X-CUSTOM-TAG"]).toStrictEqual(undefined);
    });

    it(`[${backend}] unknown attributes survive an unrelated edit`, async () => {
      const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      file.setProperties({ "X-CUSTOM-TAG": ["1"] });
      file.save();
      const once = file.getFileBuffer();
      file.dispose();

      const tl2 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file2 = await tl2.open(once);
      file2.setProperty("composer", "Edited");
      file2.save(); // no-op
      const twice = file2.getFileBuffer();
      file2.dispose();

      const tl3 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file3 = await tl3.open(twice);
      const props = file3.properties() as Record<string, string[]>;
      file3.dispose();
      expect(props["X-CUSTOM-TAG"]).toStrictEqual(["1"]);
    });

    it(`[${backend}] lowercase-named attributes survive saves (name case normalizes)`, async () => {
      // Attribute names are preserved verbatim on READ (e.g. the Vorbis-case
      // "replaygain_track_gain" found in the wild); a WRITE normalizes the
      // name to TagLib's PropertyMap case (PropertyMap::insert uppercases).
      // The contract is no data loss: the old WASI decoder dropped lowercase
      // wire keys, so a no-op save DELETED the attribute (taglib-984r
      // review). The value must survive any number of saves, identically on
      // both backends.
      const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      file.setProperties({ replaygain_track_gain: ["-3.00 dB"] });
      file.save();
      const once = file.getFileBuffer();
      file.dispose();

      const tl2 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file2 = await tl2.open(once);
      // The value is there; the name has normalized to the canonical case.
      const props2 = file2.properties() as Record<string, string[]>;
      const surviving =
        props2["replayGainTrackGain"] ?? props2["replaygain_track_gain"];
      expect(surviving).toStrictEqual(["-3.00 dB"]);
      file2.save(); // no-op: must not strip the attribute
      const twice = file2.getFileBuffer();
      file2.dispose();

      const tl3 = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file3 = await tl3.open(twice);
      const props = file3.properties() as Record<string, string[]>;
      file3.dispose();
      const survived =
        props["replayGainTrackGain"] ?? props["replaygain_track_gain"];
      expect(survived).toStrictEqual(["-3.00 dB"]);
    });

    it(`[${backend}] read surfaces mixed-case attribute names verbatim`, async () => {
      // "DeviceConformanceTemplate" in the file: a name TagLib has no property for.
      const src = new Uint8Array(await readFile(SILENCE_WMA));
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(new Uint8Array(src));
      const props = file.properties() as Record<string, string[]>;
      expect(props.DEVICECONFORMANCETEMPLATE).toStrictEqual(["L2"]);
      file.dispose();
    });

    it(`[${backend}] unrelated write preserves scoped ASF attributes and their multiplicity`, async () => {
      const seed = await wmaWithScopedAttributes();
      const before = parseAsfAttributes(seed);
      expect(
        scopedAttributes(before, "WM/COMPOSER"),
        `${backend}: seed scoped composers`,
      ).toStrictEqual(["Alice|1033|1", "Alice|1036|2"]);
      expect(scopedAttributes(before, "WM/GENRE")).toStrictEqual([
        "R&B|0|0",
        "Rock|1031|0",
      ]);

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ ALBUM: ["Unrelated Album"] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const attrs = parseAsfAttributes(saved);
      expect(
        attrs.filter((attr) => attr.name === "WM/AlbumTitle"),
        `${backend}: album attribute written`,
      ).toStrictEqual([
        {
          name: "WM/AlbumTitle",
          value: "Unrelated Album",
          language: 0,
          stream: 0,
        },
      ]);
      expect(
        scopedAttributes(attrs, "WM/COMPOSER"),
        `${backend}: scoped WM/Composer attributes untouched`,
      ).toStrictEqual(["Alice|1033|1", "Alice|1036|2"]);
      expect(
        scopedAttributes(attrs, "WM/GENRE"),
        `${backend}: localized WM/Genre untouched`,
      ).toStrictEqual(["R&B|0|0", "Rock|1031|0"]);
    });

    it(`[${backend}] clearing one ASF key removes only that key's attributes`, async () => {
      const seed = await wmaWithScopedAttributes();
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.setProperties({ COMPOSER: [] });
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const attrs = parseAsfAttributes(saved);
      expect(
        scopedAttributes(attrs, "WM/COMPOSER"),
        `${backend}: all WM/Composer attributes removed`,
      ).toStrictEqual([]);
      expect(
        scopedAttributes(attrs, "WM/GENRE"),
        `${backend}: localized WM/Genre kept`,
      ).toStrictEqual(["R&B|0|0", "Rock|1031|0"]);
    });

    it(`[${backend}] writing a key with a differently-cased on-disk attribute replaces it, not duplicates`, async () => {
      // wma-lowercase-attr.wma is a REAL wild file produced by ffmpeg: it
      // carries the Vorbis-case attribute "replaygain_track_gain". The
      // PropertyMap normalizes incoming names to upper case, so the write
      // must replace the differently-cased original, not leave a stale
      // duplicate (taglib-984r review).
      //
      // The write must collapse the differently-cased on-disk name into ONE
      // attribute — the spelling itself is TagLib's: 2.3.2 matches attribute
      // names case-insensitively and rewrites the canonical name from its
      // translation table (replaygain_track_gain), where 2.3.1 wrote the
      // property-key spelling. Assert on the raw occurrence list, not a
      // deduped set: a deduped set also passes when both spellings are
      // present, which is exactly the stale-duplicate regression this test
      // exists for (measured: a correct write leaves exactly one occurrence).
      const src = new Uint8Array(
        await readFile("tests/test-files/wma/wma-lowercase-attr.wma"),
      );
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(src);
      // Deliberately the property-key (upper) spelling: it is the casing that
      // would land beside the existing lower-case attribute if the collapse
      // regressed.
      file.setProperties({ REPLAYGAIN_TRACK_GAIN: ["-9.99 dB"] });
      file.save();
      const buf = file.getFileBuffer();
      file.dispose();

      const text = new TextDecoder("utf-16le").decode(buf);
      const names = [...text.matchAll(/[A-Za-z_]*replaygain[A-Za-z_]*/gi)].map(
        (m) => m[0],
      );
      expect(names).toStrictEqual(["replaygain_track_gain"]);

      const tlR = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const reopened = await tlR.open(buf);
      const props = reopened.properties() as Record<string, string[]>;
      expect(props.replayGainTrackGain).toStrictEqual(["-9.99 dB"]);
      reopened.dispose();
    });
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] localized multi-value attributes keep order across two unrelated edits`, async () => {
      const seed = await wmaWithLibraryAttributes([
        asfAttribute("WM/Composer", "Alice", 0x0409, 0),
        asfAttribute("WM/Composer", "Bob", 0x040c, 0),
      ]);
      const expected = ["Alice|1033|0", "Bob|1036|0"];
      expect(
        orderedAttributes(parseAsfAttributes(seed), "WM/COMPOSER"),
        `${backend}: seed physical order`,
      ).toStrictEqual(expected);

      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let once: Uint8Array;
      try {
        file.setProperties({ ALBUM: ["Unrelated Album"] });
        expect(file.save()).toStrictEqual(true);
        once = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        orderedAttributes(parseAsfAttributes(once), "WM/COMPOSER"),
        `${backend}: physical order after unrelated write`,
      ).toStrictEqual(expected);

      const tlR = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const reopened = await tlR.open(once);
      let twice: Uint8Array;
      try {
        expect(
          reopened.getProperty("COMPOSER"),
          `${backend}: public order after unrelated write`,
        ).toStrictEqual(["Alice", "Bob"]);
        reopened.setProperty("title", "Edited");
        expect(reopened.save(), `${backend}: no-op save`).toStrictEqual(true);
        twice = reopened.getFileBuffer();
      } finally {
        reopened.dispose();
      }
      expect(
        orderedAttributes(parseAsfAttributes(twice), "WM/COMPOSER"),
        `${backend}: physical order after no-op save`,
      ).toStrictEqual(expected);

      const tlFinal = await TagLib.initialize({ forceWasmType: backend });
      const final = await tlFinal.open(twice);
      try {
        expect(
          final.getProperty("COMPOSER"),
          `${backend}: public order after no-op save`,
        ).toStrictEqual(["Alice", "Bob"]);
      } finally {
        final.dispose();
      }
    });

    it(`[${backend}] tag().setTitle("") also clears a raw lowercase title attribute`, async () => {
      const seed = await wmaWithLibraryAttributes([
        asfAttribute("title", "Raw Stale", 0, 0),
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setTitle("");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      expect(
        parseAsfAttributes(saved).filter(
          (attr) => attr.name.toUpperCase() === "TITLE",
        ),
        `${backend}: raw title attribute removed`,
      ).toStrictEqual([]);

      const tlR = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const reopened = await tlR.open(saved);
      try {
        expect(reopened.tag().title, `${backend}: title cleared`).toStrictEqual(
          "",
        );
        const props = reopened.properties() as Record<string, string[]>;
        expect(
          Object.keys(props).filter((key) => key.toUpperCase() === "TITLE"),
          `${backend}: no stale title resurfaces`,
        ).toStrictEqual([]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] tag().setGenre replaces a differently-cased raw attribute`, async () => {
      const seed = await wmaWithLibraryAttributes([
        asfAttribute("wm/genre", "Raw Rock", 0, 0),
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        file.tag().setGenre("New");
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const genreAttrs = parseAsfAttributes(saved).filter(
        (attr) => attr.name.toUpperCase() === "WM/GENRE",
      );
      expect(
        genreAttrs,
        `${backend}: single canonical genre attribute`,
      ).toStrictEqual([
        { name: "WM/Genre", value: "New", language: 0, stream: 0 },
      ]);

      const tlR = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const reopened = await tlR.open(saved);
      try {
        expect(
          reopened.getProperty("GENRE"),
          `${backend}: genre reads back`,
        ).toStrictEqual(["New"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] boolean ASF attribute round-trips TRUE and FALSE`, async () => {
      const src = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      for (const [input, expected] of [
        ["TRUE", "1"],
        ["FALSE", "0"],
      ] as const) {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const file = await tl.open(src.slice());
        let saved: Uint8Array;
        try {
          file.setProperty("ISVBR", input);
          expect(file.save()).toStrictEqual(true);
          saved = file.getFileBuffer();
        } finally {
          file.dispose();
        }
        const tlR = await TagLib.initialize({ forceWasmType: OTHER[backend] });
        const reopened = await tlR.open(saved);
        try {
          expect(
            reopened.getProperty("ISVBR"),
            `${backend}: ISVBR ${input}`,
          ).toStrictEqual([expected]);
        } finally {
          reopened.dispose();
        }
      }
    });
  }
});

/**
 * Title, artist, copyright and comment have one place each in the header, for one text
 * whose length is stated in 16 bits. mutagen (Picard) and exiftool take the attributes
 * Title, Author, Copyright and Description for further values (taglib-mfmy.100, .103).
 */
describe("the four fields of the ASF content description", () => {
  const FIELDS = {
    title: "Title",
    artist: "Author",
    copyright: "Copyright",
    comment: "Description",
  } as const;
  type Field = keyof typeof FIELDS;
  const fields = Object.keys(FIELDS) as Field[];
  const attributesOf = (bytes: Uint8Array) =>
    parseAsfAttributes(bytes)
      .filter(({ name }) => Object.values<string>(FIELDS).includes(name))
      .map(({ name, value }) => `${name}=${value}`);

  for (const backend of ["wasi", "emscripten"] as const) {
    const edited = async (
      source: Uint8Array,
      edit: Record<string, string[]>,
    ): Promise<Uint8Array> => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(source.slice());
      try {
        expect(file.setProperties(edit).notStored).toStrictEqual([]);
        expect(file.save()).toBe(true);
        return file.getFileBuffer();
      } finally {
        file.dispose();
      }
    };
    const shown = async (source: Uint8Array, keys: readonly string[]) => {
      const tl = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const file = await tl.open(source.slice());
      try {
        return keys.map((key) => file.getProperty(key));
      } finally {
        file.dispose();
      }
    };

    it(`[${backend}] keeps each value of a list, where other programs look for it`, async () => {
      const source = new Uint8Array(await readFile(SILENCE_WMA));
      const list = (field: Field) => [`${field} A`, `${field} B`, `${field} C`];
      const all = Object.fromEntries(fields.map((f) => [f, list(f)]));
      const once = await edited(source, all);
      expect(await shown(once, fields)).toStrictEqual(fields.map(list));
      expect(attributesOf(once).sort()).toStrictEqual(
        fields
          .flatMap((f) => [`${FIELDS[f]}=${f} B`, `${FIELDS[f]}=${f} C`])
          .sort(),
      );
      // An edit of another field moves none of them.
      const twice = await edited(once, { album: ["X"] });
      expect(await shown(twice, fields)).toStrictEqual(fields.map(list));
      // A shorter list leaves no old value behind, and an empty one leaves none.
      const single = await edited(twice, {
        title: ["T"],
        artist: ["A"],
        copyright: [],
        comment: [],
      });
      expect(await shown(single, fields)).toStrictEqual([
        ["T"],
        ["A"],
        undefined,
        undefined,
      ]);
      expect(attributesOf(single)).toStrictEqual([]);
    });

    it(`[${backend}] shows and replaces the copy that ffmpeg writes beside the artist`, async () => {
      const source = new Uint8Array(await readFile(FIXTURE_PATH.wma));
      expect(attributesOf(source)).toStrictEqual([
        "Author=Prince and The Revolution",
      ]);
      expect(await shown(source, ["artist", "AUTHOR"])).toStrictEqual([
        ["Prince and The Revolution"],
        undefined,
      ]);
      const saved = await edited(source, { artist: ["New"] });
      expect(await shown(saved, ["artist"])).toStrictEqual([["New"]]);
      expect(attributesOf(saved)).toStrictEqual([]);
    });

    it(`[${backend}] keeps a text that is too long for the field, and the file`, async () => {
      const source = new Uint8Array(await readFile(SILENCE_WMA));
      for (const length of [32766, 32767, 40000]) {
        const long = "x".repeat(length);
        const edit = Object.fromEntries(fields.map((f) => [f, [long, f]]));
        const saved = await edited(source, { ...edit, album: ["X"] });
        const lengths = (await shown(saved, [...fields, "album"])).map((v) =>
          v?.map((text) => (text === long ? length : text)),
        );
        expect(lengths).toStrictEqual([
          ...fields.map((f) => [length, f]),
          ["X"],
        ]);
      }
    });

    it(`[${backend}] leaves properties named AUTHOR and DESCRIPTION apart`, async () => {
      const source = new Uint8Array(await readFile(SILENCE_WMA));
      const keys = ["artist", "AUTHOR", "comment", "DESCRIPTION"];
      const saved = await edited(source, {
        artist: ["A", "B"],
        AUTHOR: ["Writer"],
        comment: ["C", "D"],
        DESCRIPTION: ["Text"],
      });
      const all = [["A", "B"], ["Writer"], ["C", "D"], ["Text"]];
      expect(await shown(saved, keys)).toStrictEqual(all);
      const removed = await edited(saved, { AUTHOR: [], DESCRIPTION: [] });
      expect(await shown(removed, keys)).toStrictEqual([
        ["A", "B"],
        undefined,
        ["C", "D"],
        undefined,
      ]);
    });
  }
});
