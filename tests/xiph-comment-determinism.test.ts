/**
 * Xiph comment read/write determinism across full and partial handles.
 *
 * TagLib's Ogg::XiphComment::comment() getter mutates which field
 * (DESCRIPTION vs COMMENT) the next setComment() writes. The typed comment
 * reads and writes COMMENT only (main's contract, property-raw-values "a FLAC
 * save keeps DESCRIPTION beside COMMENT"), so read history cannot decide the
 * target, DESCRIPTION is never overwritten, and replaying the same edits on a
 * fresh handle produces the same saved bytes.
 */

import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileOperationError } from "../src/errors.ts";
import { type AudioFile, TagLib } from "../src/taglib.ts";
import { expectThrows } from "./_assert-helpers.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const BACKENDS = ["wasi", "emscripten"] as const;

function runSequence(file: AudioFile): void {
  file.tag().setComment("first");
  file.setProperties({ DESCRIPTION: ["intermediate"] });
  // Reading the scalar surface must not decide the next write's target.
  expect(file.tag().comment).toStrictEqual("first");
  file.tag().setComment("last");
}

describe("Xiph comment read/write is deterministic", () => {
  for (const backend of BACKENDS) {
    it.fails(`[${backend}] full and partial handles save the same comment [taglib-mfmy.4 2c]`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const seed = new Uint8Array(await readFile(FIXTURE_PATH.flac));

      const full = await tl.open(seed);
      let fullSaved: Uint8Array;
      try {
        runSequence(full);
        expect(full.save()).toStrictEqual(true);
        fullSaved = full.getFileBuffer();
      } finally {
        full.dispose();
      }

      const dir = await mkdtemp(join(tmpdir(), "xiph-comment-"));
      let partialSaved: Uint8Array;
      try {
        const work = join(dir, "a.flac");
        await writeFile(work, seed);
        const partial = await tl.open(new File([seed], "a.flac"), {
          partial: true,
          maxHeaderSize: 4096,
          maxFooterSize: 1024,
        });
        try {
          expectThrows(
            () => partial.getFileBuffer(),
            FileOperationError,
            "partially loaded",
          );
          runSequence(partial);
          await partial.saveToFile(work);
        } finally {
          partial.dispose();
        }
        partialSaved = new Uint8Array(await readFile(work));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }

      const reopen = async (bytes: Uint8Array) => {
        const file = await tl.open(bytes);
        try {
          return {
            comment: file.tag().comment,
            description: file.getProperty("DESCRIPTION"),
            rawComment: file.getProperty("COMMENT"),
          };
        } finally {
          file.dispose();
        }
      };
      const fullState = await reopen(fullSaved);
      const partialState = await reopen(partialSaved);
      expect(partialState).toStrictEqual(fullState);
      expect(partialState).toStrictEqual({
        comment: "last",
        description: ["intermediate"],
        rawComment: ["last"],
      });
    });
  }
});
