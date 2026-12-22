/**
 * ASF physical-record scope (round-5 review):
 *
 * - Multi-value rotation compensation follows TagLib's actual serializer
 *   partitioning (first ECDO-eligible value, first Metadata-eligible value,
 *   rest to Metadata Library) and the file's actual header-object parse order
 *   (src/capi/taglib_asf_value_order.h).
 * - The legacy numeric WM/Track attribute is owned by the track property on
 *   read and cleared with WM/TrackNumber.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import fc from "fast-check";
import { TagLib } from "../src/taglib.ts";
import { FileOperationError } from "../src/errors.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
const OTHER: Record<Backend, Backend> = {
  wasi: "emscripten",
  emscripten: "wasi",
};

const GUID = {
  ecdo: "40a4d0d207e3d21197f000a0c95ea850",
  extension: "b503bf5f2ea9cf118ee300c00c205365",
} as const;
const EXTENSION_RESERVED = new Uint8Array([
  0x11, 0xd2, 0xd3, 0xab, 0xba, 0xa9, 0xcf, 0x11, 0x8e, 0xe6, 0x00, 0xc0, 0x0c,
  0x20, 0x53, 0x65, 0x06, 0x00,
]);

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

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

/** UTF-16LE with the trailing NUL ASF Unicode strings use. */
function utf16(value: string): Uint8Array {
  const out = new Uint8Array(value.length * 2 + 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < value.length; i++) {
    view.setUint16(i * 2, value.charCodeAt(i), true);
  }
  return out;
}

/** An Extended Content Description (kind 0) attribute. */
function ecdoAttribute(
  name: string,
  value: string | Uint8Array,
  type = 0,
): Uint8Array {
  const nameBytes = utf16(name);
  const valueBytes = typeof value === "string" ? utf16(value) : value;
  return cat(
    u16(nameBytes.length),
    nameBytes,
    u16(type),
    u16(valueBytes.length),
    valueBytes,
  );
}

/** A Metadata Library (kind 2) attribute. */
function libraryAttribute(
  name: string,
  value: string | Uint8Array,
  opts: { language?: number; stream?: number; type?: number } = {},
): Uint8Array {
  const nameBytes = utf16(name);
  const valueBytes = typeof value === "string" ? utf16(value) : value;
  return cat(
    u16(opts.language ?? 0),
    u16(opts.stream ?? 0),
    u16(nameBytes.length),
    u16(opts.type ?? 0),
    u32(valueBytes.length),
    nameBytes,
    valueBytes,
  );
}

function objectBlock(guid: string, payload: Uint8Array): Uint8Array {
  return cat(hexBytes(guid), u64(24 + payload.length), payload);
}

function ecdoObject(attrs: Uint8Array[]): Uint8Array {
  return objectBlock(GUID.ecdo, cat(u16(attrs.length), ...attrs));
}

function extensionObject(children: Uint8Array[]): Uint8Array {
  const body = cat(...children);
  return objectBlock(
    GUID.extension,
    cat(EXTENSION_RESERVED, u32(body.length), body),
  );
}

interface HeaderObject {
  guid: string;
  bytes: Uint8Array;
}

function parseHeader(base: Uint8Array): {
  objects: HeaderObject[];
  tail: Uint8Array;
} {
  const view = new DataView(base.buffer, base.byteOffset, base.byteLength);
  const headerSize = Number(view.getBigUint64(16, true));
  const count = view.getUint32(24, true);
  let offset = 30;
  const objects: HeaderObject[] = [];
  for (let i = 0; i < count; i++) {
    const guid = Array.from(base.subarray(offset, offset + 16))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const size = Number(view.getBigUint64(offset + 16, true));
    objects.push({ guid, bytes: base.slice(offset, offset + size) });
    offset += size;
  }
  return { objects, tail: base.slice(headerSize) };
}

/** Rebuild the WMA fixture's header with replaced/ordered objects. */
function rebuildWma(
  base: Uint8Array,
  opts: {
    ecdo?: Uint8Array;
    extension?: Uint8Array;
    /** A second Header Extension, right behind the first. */
    extension2?: Uint8Array;
    ecdoFirst?: boolean;
    ecdoMissing?: boolean;
  } = {},
): Uint8Array {
  const { objects, tail } = parseHeader(base);
  const replace = (guid: string, bytes: Uint8Array | undefined) => {
    if (bytes === undefined) return;
    const index = objects.findIndex((obj) => obj.guid === guid);
    if (index < 0) throw new Error(`fixture has no ${guid} object`);
    objects[index] = { guid, bytes };
  };
  replace(GUID.ecdo, opts.ecdo);
  replace(GUID.extension, opts.extension);
  if (opts.ecdoFirst === true) {
    const e = objects.findIndex((obj) => obj.guid === GUID.ecdo);
    const h = objects.findIndex((obj) => obj.guid === GUID.extension);
    if (e > h) {
      const [ecdo] = objects.splice(e, 1);
      objects.splice(h, 0, ecdo);
    }
  }
  if (opts.ecdoMissing === true) {
    objects.splice(
      objects.findIndex((obj) => obj.guid === GUID.ecdo),
      1,
    );
  }
  if (opts.extension2 !== undefined) {
    objects.splice(
      objects.findIndex((obj) => obj.guid === GUID.extension) + 1,
      0,
      { guid: GUID.extension, bytes: opts.extension2 },
    );
  }
  const headerSize =
    30 + objects.reduce((sum, obj) => sum + obj.bytes.length, 0);
  const header = new Uint8Array(base.subarray(0, 30));
  const view = new DataView(header.buffer);
  view.setBigUint64(16, BigInt(headerSize), true);
  view.setUint32(24, objects.length, true);
  return cat(header, ...objects.map((obj) => obj.bytes), tail);
}

interface PhysicalAttribute {
  name: string;
  value: string;
  language: number;
  stream: number;
}

function readUtf16(bytes: Uint8Array, start: number, length: number): string {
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

const ECDO_GUID = "40a4d0d207e3d21197f000a0c95ea850";
const EXTENSION_GUID = "b503bf5f2ea9cf118ee300c00c205365";
const METADATA_GUID = "eacbf8c5af5b77488467aa8c44fa4cca";
const LIBRARY_GUID = "941c23449894d149a1411d134e457054";

function parseAttributes(bytes: Uint8Array): PhysicalAttribute[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = Number(view.getBigUint64(16, true));
  const count = view.getUint32(24, true);
  const out: PhysicalAttribute[] = [];
  const parse = (start: number, end: number, kind: 0 | 1 | 2) => {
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
        const name = readUtf16(bytes, p, nameLength);
        p += nameLength;
        const type = view.getUint16(p, true);
        const valueSize = view.getUint16(p + 2, true);
        p += 4;
        if (type === 0 || type === 3) {
          out.push({
            name,
            value:
              type === 0
                ? readUtf16(bytes, p, valueSize)
                : String(view.getUint32(p, true)),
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
        const name = readUtf16(bytes, p, nameLength);
        p += nameLength;
        if (type === 0 || type === 3) {
          out.push({
            name,
            value:
              type === 0
                ? readUtf16(bytes, p, valueSize)
                : String(view.getUint32(p, true)),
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
    if (guid === ECDO_GUID) {
      parse(offset + 24, offset + size, 0);
    } else if (guid === EXTENSION_GUID) {
      const dataStart = offset + 46;
      const dataSize = view.getUint32(offset + 42, true);
      let p = dataStart;
      while (p + 24 <= dataStart + dataSize) {
        const childGuid = Array.from(bytes.subarray(p, p + 16))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const childSize = Number(view.getBigUint64(p + 16, true));
        if (childGuid === LIBRARY_GUID) parse(p + 24, p + childSize, 2);
        else if (childGuid === METADATA_GUID) parse(p + 24, p + childSize, 1);
        p += childSize;
      }
    }
    offset += size;
    if (offset >= headerSize) break;
  }
  return out;
}

function physicalValues(bytes: Uint8Array, name: string): string[] {
  return parseAttributes(bytes)
    .filter((attr) => attr.name.toUpperCase() === name.toUpperCase())
    .map((attr) => `${attr.value}|${attr.language}|${attr.stream}`)
    .sort();
}

function propertyValues(
  file: { properties(): unknown },
  key: string,
): string[] | undefined {
  const props = file.properties() as Record<string, string[]>;
  return props[key];
}

async function loadWma(): Promise<Uint8Array> {
  return new Uint8Array(await readFile(FIXTURE_PATH.wma));
}

describe("ASF multi-value rotation follows serializer partitioning and parse order", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] mixed eligibility preserves order across consecutive saves`, async () => {
      const base = await loadWma();
      // All values live in the Metadata Library child; opening yields logical
      // order Alice, Bob, Carol. Alice and Carol are ECDO-eligible, Bob is
      // language-scoped (always Metadata Library).
      const seed = rebuildWma(base, {
        extension: extensionObject([
          objectBlock(
            LIBRARY_GUID,
            cat(
              u16(3),
              libraryAttribute("X-CUSTOM-TAG", "Alice"),
              libraryAttribute("X-CUSTOM-TAG", "Bob", { language: 1036 }),
              libraryAttribute("X-CUSTOM-TAG", "Carol"),
            ),
          ),
        ]),
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let once: Uint8Array;
      let twice: Uint8Array;
      try {
        expect(
          propertyValues(file, "X-CUSTOM-TAG"),
          `${backend}: seed logical order`,
        ).toStrictEqual(["Alice", "Bob", "Carol"]);
        file.setProperty("composer", "One");
        expect(file.save()).toStrictEqual(true);
        once = file.getFileBuffer();
        expect(
          propertyValues(file, "X-CUSTOM-TAG"),
          `${backend}: order after first save`,
        ).toStrictEqual(["Alice", "Bob", "Carol"]);
        file.setProperty("composer", "Two");
        expect(file.save()).toStrictEqual(true);
        twice = file.getFileBuffer();
        expect(
          propertyValues(file, "X-CUSTOM-TAG"),
          `${backend}: order after second save`,
        ).toStrictEqual(["Alice", "Bob", "Carol"]);
      } finally {
        file.dispose();
      }
      const expected = ["Alice|0|0", "Bob|1036|0", "Carol|0|0"];
      expect(
        physicalValues(once, "X-CUSTOM-TAG"),
        `${backend}: selectors preserved after first save`,
      ).toStrictEqual(expected);
      expect(
        physicalValues(twice, "X-CUSTOM-TAG"),
        `${backend}: selectors preserved after second save`,
      ).toStrictEqual(expected);

      const reader = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const reopened = await reader.open(twice);
      try {
        expect(
          propertyValues(reopened, "X-CUSTOM-TAG"),
          `${backend}: cross-backend order after two saves`,
        ).toStrictEqual(["Alice", "Bob", "Carol"]);
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] any order of values survives saves in any layout`, async () => {
      const base = await loadWma();
      const tl = await TagLib.initialize({ forceWasmType: backend });
      // TagLib writes the first plain value to the ECDO, the first with a stream
      // to the Metadata object, and the rest, or one over 65535 bytes, to the
      // Metadata Library; it reads them in file order.
      const kinds = {
        plain: {},
        language: { language: 1036 },
        stream: { stream: 1 },
        both: { stream: 2, language: 1 },
        long: {},
      };
      const kind = fc.constantFrom(
        ...(Object.keys(kinds) as (keyof typeof kinds)[]),
      );
      const layout = fc.record({
        ecdo: fc.constantFrom("first", "last", "missing"),
        metadata: fc.constantFrom("before", "after", "missing"),
        // The specification has one Header Extension; TagLib reads several.
        extensions: fc.constantFrom("one", "one", "split", "empty"),
      });
      const stored = (bytes: Uint8Array) =>
        physicalValues(bytes, "X-ORDER").map((value) =>
          value.replace(/x+/, "x"),
        );
      await fc.assert(
        fc.asyncProperty(
          fc.array(kind, { minLength: 2, maxLength: 5 }),
          layout,
          async (values, { ecdo, metadata, extensions }) => {
            const library = objectBlock(
              LIBRARY_GUID,
              cat(
                u16(values.length),
                ...values.map((name, i) =>
                  libraryAttribute(
                    "X-ORDER",
                    `v${i}${name === "long" ? "x".repeat(33_000) : ""}`,
                    kinds[name],
                  ),
                ),
              ),
            );
            const own = objectBlock(METADATA_GUID, u16(0));
            const objects = {
              before: [own, library],
              after: [library, own],
              missing: [library],
            }[metadata];
            const split = extensions === "split";
            const seed = rebuildWma(base, {
              ecdoFirst: ecdo === "first",
              ecdoMissing: ecdo === "missing",
              extension: extensionObject(split ? objects.slice(0, 1) : objects),
              ...(extensions === "one"
                ? {}
                : {
                    extension2: extensionObject(split ? objects.slice(1) : []),
                  }),
            });
            const file = await tl.open(seed);
            try {
              const order = [];
              for (const composer of ["One", "Two"]) {
                file.setProperty("composer", composer);
                file.save();
                order.push(
                  propertyValues(file, "X-ORDER")?.map((v) => v.slice(0, 2)),
                );
              }
              const expected = values.map((_, i) => `v${i}`);
              expect({
                order,
                stored: stored(file.getFileBuffer()),
              }).toStrictEqual({
                order: [expected, expected],
                stored: stored(seed),
              });
            } finally {
              file.dispose();
            }
          },
        ),
        { numRuns: 300 }, // Each run is two saves; 27 layouts by the order of kinds.
      );
    });

    it(`[${backend}] three saves keep values and covers in order in real files`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const data = "lib/taglib/tests/data";
      const cover = (type: "FrontCover" | "BackCover", size: number) => ({
        mimeType: "image/png",
        data: new Uint8Array(size).fill(size % 251),
        type,
      });
      for (const path of [
        FIXTURE_PATH.wma,
        `${data}/silence-1.wma`,
        `${data}/lossless.wma`,
        `${data}/real_example.wma`,
      ]) {
        const file = await tl.open(new Uint8Array(await readFile(path)));
        const values = {
          genre: ["Pop", "Rock", "Jazz"],
          composer: ["B", "A"],
        };
        file.setProperties(values);
        file.setPictures([
          cover("FrontCover", 100),
          cover("BackCover", 70_000),
        ]);
        const seen = [];
        for (const title of ["1", "2", "3"]) {
          file.setProperty("title", title);
          file.save();
          const saved = await tl.open(file.getFileBuffer());
          seen.push([
            saved.getProperty("genre"),
            saved.getProperty("composer"),
            saved.getPictures().map(({ data }) => data.length),
            saved.audioProperties()?.duration,
          ]);
          saved.dispose();
        }
        const duration = file.audioProperties()?.duration;
        file.dispose();
        const each = [values.genre, values.composer, [100, 70_000], duration];
        expect(seen, path).toStrictEqual([each, each, each]);
      }
    });

    it(`[${backend}] fully eligible values keep order when ECDO precedes the header extension`, async () => {
      const base = await loadWma();
      // The seed physically writes ECDO before the header extension and puts
      // every value in the ECDO object, so opening reads the list in order.
      const seed = rebuildWma(base, {
        ecdo: ecdoObject([
          ecdoAttribute("X-CUSTOM-TAG", "Pop"),
          ecdoAttribute("X-CUSTOM-TAG", "Rock"),
          ecdoAttribute("X-CUSTOM-TAG", "Jazz"),
        ]),
        extension: extensionObject([]),
        ecdoFirst: true,
      });
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let first: Uint8Array;
      let second: Uint8Array;
      try {
        expect(
          propertyValues(file, "X-CUSTOM-TAG"),
          `${backend}: seed logical order`,
        ).toStrictEqual(["Pop", "Rock", "Jazz"]);
        expect(file.save()).toStrictEqual(true);
        first = file.getFileBuffer();
        expect(
          propertyValues(file, "X-CUSTOM-TAG"),
          `${backend}: order after first save`,
        ).toStrictEqual(["Pop", "Rock", "Jazz"]);
        expect(file.save()).toStrictEqual(true);
        second = file.getFileBuffer();
        expect(
          propertyValues(file, "X-CUSTOM-TAG"),
          `${backend}: order after second save`,
        ).toStrictEqual(["Pop", "Rock", "Jazz"]);
      } finally {
        file.dispose();
      }
      const reader = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      for (const [label, bytes] of [
        ["first", first],
        ["second", second],
      ] as const) {
        const reopened = await reader.open(bytes);
        try {
          expect(
            propertyValues(reopened, "X-CUSTOM-TAG"),
            `${backend}: ${label} save keeps object order`,
          ).toStrictEqual(["Pop", "Rock", "Jazz"]);
        } finally {
          reopened.dispose();
        }
      }
    });
  }
});

describe("ASF legacy WM/Track ownership", () => {
  const DWORD = 3;
  const dword = (value: number) => u32(value);

  function wmaWithTrack(attrs: Uint8Array[]): Promise<Uint8Array> {
    return loadWma().then((base) =>
      rebuildWma(base, { ecdo: ecdoObject(attrs) }),
    );
  }

  for (const backend of BACKENDS) {
    it(`[${backend}] canonical plus legacy track clear removes both on both backends`, async () => {
      const seed = await wmaWithTrack([
        ecdoAttribute("WM/TrackNumber", "5"),
        ecdoAttribute("WM/Track", dword(3), DWORD),
      ]);
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(seed);
      let saved: Uint8Array;
      try {
        expect(
          file.tag().track,
          `${backend}: canonical track reads first`,
        ).toStrictEqual(5);
        file.tag().setTrack(0);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
        expect(
          file.tag().track,
          `${backend}: same-handle numeric mirror after clear`,
        ).toStrictEqual(0);
        expect(
          propertyValues(file, "trackNumber"),
          `${backend}: same-handle property after clear`,
        ).toBeUndefined();
      } finally {
        file.dispose();
      }
      expect(
        parseAttributes(saved).filter((attr) =>
          ["WM/TRACK", "WM/TRACKNUMBER"].includes(attr.name.toUpperCase()),
        ),
        `${backend}: canonical and legacy track attributes removed`,
      ).toStrictEqual([]);

      const reader = await TagLib.initialize({ forceWasmType: OTHER[backend] });
      const reopened = await reader.open(saved);
      try {
        expect(
          reopened.tag().track,
          `${backend}: reopened numeric track after clear`,
        ).toStrictEqual(0);
        expect(
          propertyValues(reopened, "trackNumber"),
          `${backend}: reopened property track after clear`,
        ).toBeUndefined();
      } finally {
        reopened.dispose();
      }
    });

    it(`[${backend}] legacy-only track reads on both backends and an unrelated write keeps it`, async () => {
      const seed = await wmaWithTrack([
        ecdoAttribute("WM/Track", dword(3), DWORD),
      ]);
      for (const readerBackend of BACKENDS) {
        const tl = await TagLib.initialize({ forceWasmType: readerBackend });
        const file = await tl.open(seed.slice());
        try {
          expect(
            file.tag().track,
            `${backend} seed read on ${readerBackend}: scalar track`,
          ).toStrictEqual(3);
          expect(
            propertyValues(file, "trackNumber"),
            `${backend} seed read on ${readerBackend}: property track`,
          ).toStrictEqual(["3"]);
          if (readerBackend !== backend) continue;
          file.setProperties({ TITLE: ["Unrelated"] });
          expect(file.save()).toStrictEqual(true);
          const saved = file.getFileBuffer();
          expect(
            parseAttributes(saved).filter(
              (attr) => attr.name.toUpperCase() === "WM/TRACK",
            ),
            `${backend}: legacy attribute kept by unrelated write`,
          ).toHaveLength(1);
          const reopened = await tl.open(saved);
          try {
            expect(
              reopened.tag().track,
              `${backend}: legacy track survives unrelated write`,
            ).toStrictEqual(3);
          } finally {
            reopened.dispose();
          }
        } finally {
          file.dispose();
        }
      }
    });
  }
});
