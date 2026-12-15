/**
 * Thin-10: native file-class selection must resolve ambiguous byte patterns
 * from structural evidence, not from properties derived from those same bytes,
 * and an established parser owns its reparse.
 *
 * Regressions:
 *  - a MOD whose title starts with "MP+7" or "TTA1abcdefghijklmnop" must open
 *    as MOD and stay MOD through edits/saves and reopen
 *  - both initial-open and title-edit scenarios on both backends and input
 *    modes, asserting the MOD signature and pattern bytes survive unchanged
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";

const MOD_FIXTURE = "tests/test-files/mod/mod-id3-title.mod";
const BACKENDS = ["wasi", "emscripten"] as const;
type Backend = (typeof BACKENDS)[number];
type Mode = "buffer" | "path";
const MODES: readonly Mode[] = ["buffer", "path"];
const UNTRUSTED_TITLES = ["MP+7", "TTA1abcdefghijklmnop"] as const;

function bytesAt(offset: number, length: number, source: Uint8Array): string {
  return String.fromCharCode(...source.subarray(offset, offset + length));
}

function withTitle(source: Uint8Array, title: string): Uint8Array {
  const out = source.slice();
  out.fill(0, 0, 20);
  out.set(new TextEncoder().encode(title).subarray(0, 20), 0);
  return out;
}

async function readPath(path: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(path));
}

async function openMode(
  tl: TagLib,
  mode: Mode,
  path: string,
  bytes: Uint8Array,
): Promise<AudioFile> {
  return mode === "path" ? tl.open(path, { partial: false }) : tl.open(bytes);
}

describe("selector structural evidence", () => {
  for (const backend of BACKENDS) {
    for (const mode of MODES) {
      it(`[${backend}] ${mode}: a MOD carrying an ambiguous title opens as MOD and survives an edit`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = await readPath(MOD_FIXTURE);
        const pattern = original.slice(1084);
        for (const title of UNTRUSTED_TITLES) {
          const source = withTitle(original, title);
          const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-initial-"));
          try {
            const path = join(dir, "initial.mod");
            if (mode === "path") await writeFile(path, source);
            const file = await openMode(tl, mode, path, source);
            let saved: Uint8Array;
            try {
              expect(
                file.getFormat(),
                `${title}: initial open native class`,
              ).toStrictEqual("MOD");
              const opened =
                mode === "path" ? await readPath(path) : file.getFileBuffer();
              expect(bytesAt(1080, 4, opened)).toStrictEqual("8CHN");
              expect(opened.slice(1084)).toStrictEqual(pattern);
              file.tag().setTitle("Kept MOD");
              expect(
                file.save(),
                `${title}: save from initial ambiguous open`,
              ).toStrictEqual(true);
              saved =
                mode === "path" ? await readPath(path) : file.getFileBuffer();
              expect(bytesAt(1080, 4, saved)).toStrictEqual("8CHN");
              expect(saved.slice(1084)).toStrictEqual(pattern);
            } finally {
              file.dispose();
            }
            const reopened = await openMode(tl, mode, path, saved);
            try {
              expect(
                reopened.getFormat(),
                `${title}: reopen native class`,
              ).toStrictEqual("MOD");
              const bytes =
                mode === "path"
                  ? await readPath(path)
                  : reopened.getFileBuffer();
              expect(bytesAt(1080, 4, bytes)).toStrictEqual("8CHN");
              expect(bytes.slice(1084)).toStrictEqual(pattern);
            } finally {
              reopened.dispose();
            }
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }
      });

      it(`[${backend}] ${mode}: editing an established MOD to an ambiguous title saves and reopens as MOD`, async () => {
        const tl = await TagLib.initialize({ forceWasmType: backend });
        const original = await readPath(MOD_FIXTURE);
        const pattern = original.slice(1084);
        for (const title of UNTRUSTED_TITLES) {
          const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-edit-"));
          try {
            const path = join(dir, "edit.mod");
            if (mode === "path") await writeFile(path, original);
            const file = await openMode(tl, mode, path, original);
            let saved: Uint8Array;
            try {
              expect(file.getFormat()).toStrictEqual("MOD");
              file.tag().setTitle(title);
              expect(
                file.save(),
                `${title}: save after title edit`,
              ).toStrictEqual(true);
              saved =
                mode === "path" ? await readPath(path) : file.getFileBuffer();
            } finally {
              file.dispose();
            }
            expect(bytesAt(1080, 4, saved)).toStrictEqual("8CHN");
            expect(saved.slice(1084)).toStrictEqual(pattern);

            const reopened = await openMode(tl, mode, path, saved);
            try {
              expect(
                reopened.getFormat(),
                `${title}: reopen native class`,
              ).toStrictEqual("MOD");
              const bytes =
                mode === "path"
                  ? await readPath(path)
                  : reopened.getFileBuffer();
              expect(bytesAt(1080, 4, bytes)).toStrictEqual("8CHN");
              expect(bytes.slice(1084)).toStrictEqual(pattern);
            } finally {
              reopened.dispose();
            }
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }
      });
    }
  }
});
