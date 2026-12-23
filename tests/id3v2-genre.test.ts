/**
 * @fileoverview Genres in an ID3v2 TCON frame (taglib-mfmy.34). ID3v2.3 puts
 * an ID3v1 genre number in parentheses, "(17)", and escapes text that starts
 * with one as "((". TagLib takes any leading "(...)" for a number and drops
 * it, so "(Live)" read as no genre and a save that changed nothing deleted it.
 */

import { describe, expect, it } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { TagLib } from "../src/taglib.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

/** A TCON's text and the genres it states. */
const GENRES: ReadonlyArray<[string, string[]]> = [
  ["(Live)", ["(Live)"]],
  // "((" is an escape in ID3v2.3 only; these frames are ID3v2.4.
  ["((Live)", ["((Live)"]],
  ["(((x", ["(((x"]],
  ["(Live) Rock", ["(Live) Rock"]],
  ["(17)((Live)", ["Rock", "((Live)"]],
  ["(17)(Live)", ["Rock", "(Live)"]],
  ["()", ["()"]],
  ["(Live)\u0000Jazz", ["(Live)", "Jazz"]],
  // BASELINES: TagLib's own reading, unchanged.
  ["(17)", ["Rock"]],
  ["17", ["Rock"]],
  ["(17)Rock", ["Rock"]],
  ["(4)Eurodisco", ["Disco", "Eurodisco"]],
  ["(51)(39)", ["Techno-Industrial", "Noise"]],
  ["Rock (Live)", ["Rock (Live)"]],
  ["(unclosed", ["(unclosed"]],
];

const FILES = {
  mp3: FIXTURE_PATH.mp3,
  wav: FIXTURE_PATH.wav,
  tta: FIXTURE_PATH.tta,
  aiff: "tests/test-files/aiff/kiss-snippet.aiff",
  flac: "tests/test-files/flac/flac-prepended-id3v2.flac",
} as const;

describe("a TCON genre in parentheses is text unless it names a genre number", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    for (const [format, path] of Object.entries(FILES)) {
      it(`[${backend}] ${format}: reads it, and keeps it through saves`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const source = new Uint8Array(await readFile(path));
        const results: unknown[] = [];
        for (const [text] of GENRES) {
          const file = await tl.open(source.slice());
          // FLAC reads its Vorbis genre first.
          file.setProperties({ genre: [] });
          file.setId3v2Frames("TCON", [
            new TextEncoder().encode(`\u0003${text}`),
          ]);
          file.save();
          const reads: unknown[] = [];
          let bytes = file.getFileBuffer();
          file.dispose();
          for (let save = 0; save < 2; save++) {
            const again = await tl.open(bytes);
            reads.push(again.properties().genre);
            again.save();
            bytes = again.getFileBuffer();
            again.dispose();
          }
          results.push([text, ...reads]);
        }
        expect(results).toStrictEqual(
          GENRES.map(([text, genres]) => [text, genres, genres]),
        );
      });
    }
  }
});
