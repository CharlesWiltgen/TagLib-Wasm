/**
 * Thin-10: path bytes and their descriptor generation are one acquisition
 * result, carried into the backing; no later pathname lookup manufactures an
 * open-time identity, and partial window geometry comes from the same
 * descriptor that supplied the bytes.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { FileOperationError } from "../src/errors.ts";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  getPlatformIO,
} from "../src/runtime/platform-io.ts";
import { TagLib } from "../src/taglib.ts";
import { expectRejects } from "./_assert-helpers.ts";
import { getNodeFsSync } from "../src/utils/node-fs.ts";

const FLAC = "tests/test-files/flac/kiss-snippet.flac";
const WINDOWS = {
  partial: true,
  maxHeaderSize: 4096,
  maxFooterSize: 1024,
} as const;
const BACKENDS = ["wasi", "emscripten"] as const;

afterEach(() => {
  _resetPlatformIO();
});

function mutateFlacTitle(source: Uint8Array, title: string): Uint8Array {
  const out = source.slice();
  const needle = new TextEncoder().encode("Kiss");
  const at = out.findIndex((_, i) =>
    needle.every((byte, j) => out[i + j] === byte),
  );
  if (at < 0) throw new Error("FLAC title Kiss not found");
  out.set(new TextEncoder().encode(title).subarray(0, 4), at);
  return out;
}

/** A source path whose WASI path-mode route cannot resolve it, forcing the
 * buffer/partial path loader on every platform. */
async function inputFor(
  backend: (typeof BACKENDS)[number],
  dir: string,
  name: string,
): Promise<{ target: string; input: string }> {
  const target = join(dir, name);
  if (backend !== "wasi") return { target, input: target };
  const sub = join(dir, "sub");
  await mkdir(sub, { recursive: true });
  return { target, input: `${sub}${sep}..${sep}${name}` };
}

async function replaceFile(path: string, replacement: Uint8Array) {
  const tmp = `${path}.replacement`;
  await writeFile(tmp, replacement);
  await rm(path, { force: true });
  await rename(tmp, path);
}

describe("descriptor identity carried with path bytes", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] keeps the descriptor generation when the initial pathname stat is unavailable`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-id-"));
      const { target, input } = await inputFor(backend, dir, "source.flac");
      const original = new Uint8Array(await readFile(FLAC));
      const replacement = mutateFlacTitle(original, "Mist");
      await writeFile(target, original);

      const fs = getNodeFsSync() as unknown as {
        statSync: (p: string) => unknown;
      };
      const originalStat = fs.statSync;
      let inputStats = 0;
      let swapped = false;
      fs.statSync = (p: string) => {
        if (p === input) {
          inputStats++;
          if (inputStats === 1) {
            return { ...(originalStat(p) as Record<string, unknown>), ino: 0 };
          }
        }
        return originalStat(p);
      };

      const real = getPlatformIO();
      _setPlatformIOForTesting({
        ...real,
        async readFile(path, expected) {
          const result = await real.readFile(path, expected);
          if (!swapped && path === input) {
            swapped = true;
            await replaceFile(target, replacement);
          }
          return result;
        },
      });

      try {
        const file = await tl.open(input, { partial: false });
        try {
          expect(swapped).toStrictEqual(true);
          expect(file.getFormat()).toStrictEqual("FLAC");
          file.tag().setTitle("Edited A");
          await expectRejects(
            () => file.saveToFile(),
            FileOperationError,
            "changed since it was opened",
          );
        } finally {
          file.dispose();
        }
        expect(
          new Uint8Array(await readFile(target)),
          "the replacement recording must not receive A's edits",
        ).toStrictEqual(replacement);
      } finally {
        fs.statSync = originalStat;
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`[${backend}] refuses a path save when neither pathname nor descriptor identity exists`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-none-"));
      const { target, input } = await inputFor(backend, dir, "source.flac");
      const original = new Uint8Array(await readFile(FLAC));
      const replacement = mutateFlacTitle(original, "Mist");
      await writeFile(target, original);

      const fs = getNodeFsSync() as unknown as {
        statSync: (p: string) => unknown;
      };
      const originalStat = fs.statSync;
      fs.statSync = (p: string) =>
        p === input
          ? { ...(originalStat(p) as Record<string, unknown>), ino: 0 }
          : originalStat(p);

      const real = getPlatformIO();
      _setPlatformIOForTesting({
        ...real,
        async readFile(path, expected) {
          const result = await real.readFile(path, expected);
          const rec = result as unknown as Record<string, unknown>;
          if (
            path === input &&
            rec !== null &&
            typeof rec === "object" &&
            "data" in rec
          ) {
            return { ...rec, identity: undefined } as unknown as typeof result;
          }
          return result;
        },
      });

      try {
        const file = await tl.open(input, { partial: false });
        try {
          expect(file.getFormat()).toStrictEqual("FLAC");
          fs.statSync = originalStat;
          await replaceFile(target, replacement);
          file.tag().setTitle("Edited A");
          await expectRejects(
            () => file.saveToFile(),
            FileOperationError,
            "identity",
          );
        } finally {
          file.dispose();
        }
        expect(new Uint8Array(await readFile(target))).toStrictEqual(
          replacement,
        );
      } finally {
        fs.statSync = originalStat;
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("partial window geometry from the descriptor", () => {
  for (const backend of BACKENDS) {
    it(`[${backend}] uses the descriptor's file size when a pathname stat disagrees`, async () => {
      const tl = await TagLib.initialize({ forceWasmType: backend });
      const dir = await mkdtemp(join(tmpdir(), "taglib-thin10-geo-"));
      const { target, input } = await inputFor(backend, dir, "source.flac");
      const original = new Uint8Array(await readFile(FLAC));
      await writeFile(target, original);

      const full = await tl.open(original, { partial: false });
      const fullBitrate = full.audioProperties()?.bitrate;
      full.dispose();

      const real = getPlatformIO();
      _setPlatformIOForTesting({
        ...real,
        async stat(path) {
          const info = await real.stat(path);
          return path === input
            ? { ...info, size: original.length + 8192 }
            : info;
        },
      });

      try {
        const file = await tl.open(input, WINDOWS);
        try {
          expect(
            file.audioProperties()?.bitrate,
            "geometry must come from the bytes' descriptor, not a pathname stat",
          ).toStrictEqual(fullBitrate);
          file.tag().setTitle("Descriptor Geometry");
          await file.saveToFile();
        } finally {
          file.dispose();
        }
        const reopened = await tl.open(new Uint8Array(await readFile(target)), {
          partial: false,
        });
        try {
          expect(reopened.tag().title).toStrictEqual("Descriptor Geometry");
        } finally {
          reopened.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
