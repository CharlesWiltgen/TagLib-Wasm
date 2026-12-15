/**
 * Thin-7 text boundary: one well-formed-string policy covers every public
 * textual write before either binding sees a mutation, and complete lists are
 * validated before anything is written.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import { MetadataError } from "../src/errors.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";
import { TEST_PICTURES } from "./test-utils.ts";

const BACKENDS = ["wasi", "emscripten"] as const;
const APPLE = "com.apple.iTunes";
const ILL = "Before\uD800After";

function expectMetadataError(operation: () => void): void {
  expect(operation).toThrow(MetadataError);
}

describe("well-formed string policy for structured writes", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] MP4 exact items and freeform components reject ill-formed UTF-16 before mutating`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.m4a)),
      );
      try {
        file.setMP4Item(`----:${APPLE}:KEEP`, "original");
        expectMetadataError(() => file.setMP4Item(`----:${APPLE}:KEEP`, ILL));
        expectMetadataError(() =>
          file.setMP4Item(`----:${APPLE}:\uD800`, "value"),
        );
        expectMetadataError(() => file.removeMP4Item(`----:${APPLE}:\uD800`));
        expect(file.getMP4Item(`----:${APPLE}:KEEP`)).toStrictEqual("original");

        file.setMP4FreeformItems([
          { mean: APPLE, name: "BASE", type: "utf8", value: "base" },
        ]);
        expectMetadataError(() =>
          file.setMP4FreeformItems([
            { mean: APPLE, name: "FIRST", type: "utf8", value: "ok" },
            { mean: APPLE, name: "SECOND", type: "utf8", value: ILL },
          ]),
        );
        expectMetadataError(() =>
          file.setMP4FreeformItems([
            { mean: `${APPLE}\uD800`, name: "X", type: "utf8", value: "ok" },
          ]),
        );
        expectMetadataError(() =>
          file.setMP4FreeformItems([
            { mean: APPLE, name: "X\uD800", type: "utf8", value: "ok" },
          ]),
        );
        expect(
          file.getMP4FreeformItems().map((item) => item.name),
        ).toStrictEqual(["BASE"]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] chapters reject ill-formed titles and ids without replacing existing chapters`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      try {
        file.setChapters([{ startTimeMs: 0, endTimeMs: 1000, title: "KEEP" }]);
        expectMetadataError(() =>
          file.setChapters([
            { startTimeMs: 0, endTimeMs: 1000, title: "NEW" },
            { startTimeMs: 1000, endTimeMs: 2000, title: ILL },
          ]),
        );
        expectMetadataError(() =>
          file.setChapters([
            { startTimeMs: 0, endTimeMs: 1000, title: "OK", id: ILL },
          ]),
        );
        expect(
          file.getChapters().map((chapter) => chapter.title),
        ).toStrictEqual(["KEEP"]);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] pictures reject ill-formed descriptions and mime types without replacing existing pictures`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      try {
        file.setPictures([TEST_PICTURES.frontCover]);
        const before = file.getPictures().map((p) => p.description);
        expectMetadataError(() =>
          file.setPictures([
            TEST_PICTURES.backCover,
            { ...TEST_PICTURES.frontCover, description: ILL },
          ]),
        );
        expectMetadataError(() =>
          file.setPictures([
            { ...TEST_PICTURES.frontCover, mimeType: `image/\uD800` },
          ]),
        );
        expectMetadataError(() =>
          file.addPicture({ ...TEST_PICTURES.frontCover, description: ILL }),
        );
        expect(file.getPictures().map((p) => p.description)).toStrictEqual(
          before,
        );
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] synchronized lyrics reject ill-formed strings across the complete list`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      try {
        file.setSynchronizedLyrics([
          {
            language: "eng",
            description: "KEEP",
            lines: [{ timeMs: 0, text: "Line" }],
          },
        ]);
        const before = file.getSynchronizedLyrics();
        expectMetadataError(() =>
          file.setSynchronizedLyrics([
            {
              language: "eng",
              description: "NEW",
              lines: [{ timeMs: 0, text: "new" }],
            },
            { language: "eng", description: ILL, lines: [] },
          ]),
        );
        expectMetadataError(() =>
          file.setSynchronizedLyrics([
            {
              language: "eng",
              lines: [{ timeMs: 0, text: ILL }],
            },
          ]),
        );
        expectMetadataError(() =>
          file.setSynchronizedLyrics([{ language: ILL, lines: [] }]),
        );
        expect(file.getSynchronizedLyrics()).toStrictEqual(before);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] lyrics reject ill-formed text and metadata without replacing existing lyrics`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.flac)),
      );
      try {
        file.setLyrics([{ text: "KEEP" }]);
        const before = file.getLyrics();
        expectMetadataError(() =>
          file.setLyrics([{ text: "NEW" }, { text: ILL }]),
        );
        expectMetadataError(() =>
          file.setLyrics([{ text: "OK", description: ILL }]),
        );
        expectMetadataError(() =>
          file.setLyrics([{ text: "OK", language: ILL }]),
        );
        expect(file.getLyrics()).toStrictEqual(before);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] ratings reject ill-formed emails without replacing existing ratings`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.mp3)),
      );
      try {
        file.setRatings([
          { rating: 0.5, email: "keep@example.com", counter: 1 },
        ]);
        const before = file.getRatings();
        expectMetadataError(() =>
          file.setRatings([
            { rating: 0.25, email: "new@example.com", counter: 0 },
            { rating: 0.75, email: ILL, counter: 0 },
          ]),
        );
        expectMetadataError(() => file.setRating(0.4, ILL));
        expect(file.getRatings()).toStrictEqual(before);
      } finally {
        file.dispose();
      }
    });

    it(`[${backend}] BWF iXML and bext reject ill-formed text without replacing existing values`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const file = await tl.open(
        new Uint8Array(await readFile(FIXTURE_PATH.wav)),
      );
      try {
        file.setIxml("<x>keep</x>");
        expectMetadataError(() => file.setIxml("<x>\uD800</x>"));
        expect(file.getIxml()).toStrictEqual("<x>keep</x>");

        const bext = {
          description: "KEEP",
          originator: "orig",
          originatorReference: "ref",
          originationDate: "2026-01-01",
          originationTime: "00:00:00",
          timeReferenceSamples: 0n,
          version: 0,
          codingHistory: "A=PCM\r\n",
        };
        file.setBext(bext);
        expectMetadataError(() => file.setBext({ ...bext, description: ILL }));
        expectMetadataError(() =>
          file.setBext({ ...bext, codingHistory: `A=PCM\uD800` }),
        );
        expect(file.getBext()?.description).toStrictEqual("KEEP");
        expect(file.getBext()?.codingHistory).toStrictEqual("A=PCM\r\n");
      } finally {
        file.dispose();
      }
    });
  }
});
