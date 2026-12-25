#!/usr/bin/env node
/**
 * Runs the browser bundles in an engine without `Symbol.dispose`, as Safari before 27,
 * Chrome before 134 and Firefox before 141 are. The `using` statements of the source are
 * lowered in the bundles, and then find `Symbol.for("Symbol.dispose")` there, which every
 * object that is disposed of has to define (src/utils/dispose.ts).
 *
 * Node.js has the symbol and it cannot be deleted, so `Symbol` is replaced before the
 * bundles load.
 *
 * With --added-later, an app adds a `Symbol.dispose` of its own after the import.
 *
 * Usage: node scripts/smoke-no-dispose.mjs [--added-later] (needs a built dist/)
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const native = globalThis.Symbol;
const older = Object.assign((description) => native(description), {
  for: native.for,
  keyFor: native.keyFor,
});
for (const name of Object.getOwnPropertyNames(native)) {
  if (typeof native[name] !== "symbol" || /dispose$/i.test(name)) continue;
  older[name] = native[name];
}
older.prototype = native.prototype;
globalThis.Symbol = older;
assert.equal(Symbol.dispose, undefined);

const at = (path) => new URL(`../${path}`, import.meta.url);
const fixture = async (path) =>
  new Uint8Array(await readFile(at(`tests/test-files/${path}`)));
const wasmBinary = new Uint8Array(await readFile(at("dist/taglib-web.wasm")));
const { TagLib } = await import(at("dist/index.browser.js").href);
const isAddedLater = process.argv.includes("--added-later");
if (isAddedLater) Symbol.dispose = native("Symbol.dispose");
const name = Symbol.dispose ?? Symbol.for("Symbol.dispose");

const taglib = await TagLib.initialize({ wasmBinary });
for (const path of [
  "mp3/kiss-snippet.mp3",
  "flac/kiss-snippet.flac",
  "mp4/kiss-snippet.m4a",
  "wav/kiss-snippet.wav",
]) {
  const file = await taglib.open(await fixture(path));
  file.setProperties({ title: ["Older"] });
  file.setPictures([
    { mimeType: "image/png", data: new Uint8Array(9), type: "FrontCover" },
  ]);
  file.save();
  const again = await taglib.open(file.getFileBuffer());
  assert.deepEqual(again.properties().title, ["Older"], path);
  assert.equal(again.getPictures().length, 1, path);
  // What a `using` statement of the caller does, once lowered.
  for (const open of [file, again]) open[name]();
  assert.throws(() => file.properties(), { code: "HANDLE_DISPOSED" }, path);
}

console.log(
  `the browser bundles run ${isAddedLater ? "with a later" : "without"} Symbol.dispose`,
);
