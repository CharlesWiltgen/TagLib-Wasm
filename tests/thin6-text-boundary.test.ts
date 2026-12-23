/**
 * Thin-6 text boundary: empty property keys, ill-formed UTF-16 strings and
 * embedded NULs are rejected at the shared public boundary before either
 * binding mutates.
 */

import { isTagLibError } from "../src/errors.ts";
import { withCode } from "./_assert-helpers.ts";
import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH, type Format, FORMATS } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const APPLE_MEAN = "com.apple.iTunes";

async function seedBinaryBarcode(tl: TagLib): Promise<Uint8Array> {
  const seeded = await tl.open(
    new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
  );
  try {
    seeded.setMP4FreeformItems([
      {
        mean: APPLE_MEAN,
        name: "BARCODE",
        type: "jpeg",
        value: new Uint8Array([1, 2, 3, 4]),
      },
    ]);
    expect(seeded.save()).toStrictEqual(true);
    return seeded.getFileBuffer();
  } finally {
    seeded.dispose();
  }
}

function hasBinaryBarcode(file: {
  getMP4FreeformItems(): Array<{
    name: string;
    type: string;
    value: unknown;
  }>;
}): boolean {
  return file
    .getMP4FreeformItems()
    .some(
      (item) =>
        item.name === "BARCODE" &&
        item.type === "jpeg" &&
        item.value instanceof Uint8Array &&
        item.value.length === 4 &&
        item.value[0] === 1 &&
        item.value[1] === 2 &&
        item.value[2] === 3 &&
        item.value[3] === 4,
    );
}

function expectInvalidArgument(operation: () => void): void {
  expect(operation).toThrow(withCode("INVALID_ARGUMENT"));
}

describe("empty property keys", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects empty keys before either binding mutates`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = await seedBinaryBarcode(tl);
      const file = await tl.open(seed.slice());
      let saved: Uint8Array;
      try {
        const before = file.properties();
        expectInvalidArgument(() => file.setProperty("", "x"));
        // A rejected batch must leave every earlier edit and the mapped atom
        // untouched on both backends.
        expectInvalidArgument(() =>
          file.setProperties({ title: ["Changed"], "": ["x"] }),
        );
        expect(file.properties()).toStrictEqual(before);
        expect(hasBinaryBarcode(file)).toStrictEqual(true);
        expect(file.save()).toStrictEqual(true);
        saved = file.getFileBuffer();
      } finally {
        file.dispose();
      }
      const reopened = await tl.open(saved);
      try {
        expect(hasBinaryBarcode(reopened)).toStrictEqual(true);
        expect(reopened.properties().title).not.toStrictEqual(["Changed"]);
      } finally {
        reopened.dispose();
      }
    });
  }
});

describe("ill-formed UTF-16 strings", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] rejects unpaired surrogates in scalar and property writes`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      try {
        const before = file.properties();
        const titleBefore = file.tag().title;

        expectInvalidArgument(() => file.tag().setTitle("A\uD800"));
        expect(file.tag().title).toStrictEqual(titleBefore);

        expectInvalidArgument(() => file.setProperty("title", "B\uDC00"));
        expectInvalidArgument(() => file.tag().setDate("2020\uD800"));
        expectInvalidArgument(() =>
          file.setProperties({ title: ["OK"], artist: ["A\uD800"] }),
        );
        expect(file.properties()).toStrictEqual(before);
        expect(file.tag().title).toStrictEqual(titleBefore);
      } finally {
        file.dispose();
      }
    });
  }
});

// TagLib ends (Vorbis, MP4, ASF, Matroska, COMM) or splits (ID3v2 text, APEv2)
// text at a NUL, and one inside a picture, SYLT or POPM string shifts the data
// behind it: a WMA cover lost its image, a rating its counter (taglib-mfmy.28).
describe("strings with an embedded NUL", () => {
  const NUL = "a\0b";
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const picture = {
    mimeType: "image/png",
    data: png,
    type: "FrontCover",
  } as const;
  const WRITES: ReadonlyArray<[string, Format, (file: AudioFile) => void]> = [
    ...FORMATS.map(
      (format) =>
        [
          "setProperties",
          format,
          (file: AudioFile) =>
            file.setProperties({ artist: ["OK"], title: ["OK", NUL] }),
        ] as [string, Format, (file: AudioFile) => void],
    ),
    ["setProperty", "flac", (file) => file.setProperty("title", NUL)],
    ["tag().setTitle", "flac", (file) => file.tag().setTitle(NUL)],
    ["tag().setDate", "flac", (file) => file.tag().setDate("2020\0")],
    [
      "picture description",
      "wma",
      (file) => file.setPictures([{ ...picture, description: NUL }]),
    ],
    [
      "picture mime type",
      "mp3",
      (file) => file.addPicture({ ...picture, mimeType: "image/png\0" }),
    ],
    [
      "chapter title",
      "m4a",
      (file) => file.setChapters([{ startTimeMs: 0, title: NUL }]),
    ],
    ["lyrics", "flac", (file) => file.setLyrics([{ text: NUL }])],
    [
      "synchronized lyrics",
      "mp3",
      (file) =>
        file.setSynchronizedLyrics([
          {
            language: "eng",
            lines: [{ text: NUL, timeMs: 0 }],
          },
        ]),
    ],
    [
      "rating email",
      "mp3",
      (file) => file.setRatings([{ rating: 0.6, email: NUL, counter: 3 }]),
    ],
    [
      "bext",
      "wav",
      (file) =>
        file.setBext({
          description: NUL,
          originator: "",
          originatorReference: "",
          originationDate: "",
          originationTime: "",
          timeReferenceSamples: 0n,
          version: 1,
          codingHistory: "",
        }),
    ],
    ["iXML", "wav", (file) => file.setIxml("<a>\0</a>")],
    ["MP4 item", "m4a", (file) => file.setMP4Item("\u00a9nam", NUL)],
    [
      "MP4 freeform item",
      "m4a",
      (file) =>
        file.setMP4FreeformItems([
          { mean: APPLE_MEAN, name: "N", type: "utf8", value: NUL },
        ]),
    ],
    [
      "MP4 freeform item, UTF-8 by type code",
      "m4a",
      (file) =>
        file.setMP4FreeformItems([
          {
            mean: APPLE_MEAN,
            name: "N",
            type: "other",
            typeCode: 1,
            value: new TextEncoder().encode(NUL),
          },
        ]),
    ],
  ];

  it("MP4 freeform UTF-8 bytes that are malformed are rejected, not stored empty", async () => {
    for (const backend of BACKENDS) {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        expectInvalidArgument(() =>
          file.setMP4FreeformItems([
            {
              mean: APPLE_MEAN,
              name: "N",
              type: "other",
              typeCode: 1,
              value: new Uint8Array([0x61, 0xff, 0x62]),
            },
          ]),
        );
      } finally {
        file.dispose();
      }
    }
  });

  for (const backend of BACKENDS) {
    it(`[${backend}] are rejected by every text write, and nothing changes`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const results: unknown[] = [];
      const savedAfter = async (
        format: Format,
        edit: (file: AudioFile) => void,
      ): Promise<Uint8Array> => {
        const file = await tl.open(
          new Uint8Array(await readFile(FIXTURE_PATH[format])),
        );
        try {
          edit(file);
          expect(file.save()).toStrictEqual(true);
          return file.getFileBuffer();
        } finally {
          file.dispose();
        }
      };
      for (const [label, format, write] of WRITES) {
        let error: unknown;
        const untouched = await savedAfter(format, () => {});
        const rejected = await savedAfter(format, (file) => {
          try {
            write(file);
          } catch (caught) {
            error = caught;
          }
        });
        results.push([
          label,
          format,
          isTagLibError(error, "INVALID_ARGUMENT") &&
            error.message.includes("embedded NUL"),
          Buffer.compare(untouched, rejected) === 0,
        ]);
      }
      expect(results).toStrictEqual(
        WRITES.map(([label, format]) => [label, format, true, true]),
      );
    });
  }
});
