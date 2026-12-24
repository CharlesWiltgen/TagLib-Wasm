#!/usr/bin/env node
/**
 * Makes an Emscripten build refuse the .wasm of any other build.
 *
 * emcc gives imports and exports one-letter names, new ones in each build, so the glue of
 * one build would call wrong functions in the .wasm of another. The name of the module that
 * the .wasm imports from becomes `tl_` and a hash of the .wasm, and the glue provides its
 * imports under that name only. The engine compares the two when it instantiates, before
 * any code runs, however the .wasm was loaded. src/errors/unexpected-error.ts names the
 * error.
 *
 * Usage: node scripts/pair-wasm-with-glue.mjs <file.wasm> <glue.js>
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

const IMPORT_SECTION = 2;
const FUNCTION_IMPORT = 0;
const GLUE_IMPORTS =
  /var\s+imports\s*=\s*\{\s*"?[\w$]+"?\s*:\s*wasmImports\s*\}/g;

const damaged = (what) => new Error(`The .wasm is damaged: ${what}`);

/** The unsigned LEB128 number at `at`, and where it ends. */
function readNumber(bytes, at) {
  let value = 0;
  for (let shift = 0; shift < 35; shift += 7) {
    if (at >= bytes.length) throw damaged("it ends within a number");
    const byte = bytes[at++];
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return [value, at];
  }
  throw damaged("a number is too long");
}

function writeNumber(value) {
  const bytes = [];
  for (; value > 0x7f; value >>>= 7) bytes.push((value & 0x7f) | 0x80);
  return Buffer.from([...bytes, value]);
}

const withLength = (bytes) => Buffer.concat([writeNumber(bytes.length), bytes]);

/** The import section `section` with `name` as the module of every import. */
function renamed(section, name) {
  const [count, first] = readNumber(section, 0);
  const parts = [writeNumber(count)];
  let at = first;
  for (let i = 0; i < count; i++) {
    const [moduleLength, module] = readNumber(section, at);
    const field = module + moduleLength;
    const [fieldLength, fieldName] = readNumber(section, field);
    const kind = fieldName + fieldLength;
    if (section[kind] !== FUNCTION_IMPORT) {
      throw new Error(`Import ${i} is no function: kind ${section[kind]}`);
    }
    const [, end] = readNumber(section, kind + 1);
    parts.push(withLength(Buffer.from(name)), section.subarray(field, end));
    at = end;
  }
  if (at !== section.length) {
    throw damaged("its imports do not end with their section");
  }
  return Buffer.concat(parts);
}

/** `wasm` with `name` as the module of every import. */
export function renameImportModule(wasm, name) {
  let imports;
  for (let at = 8; at < wasm.length;) {
    const [length, start] = readNumber(wasm, at + 1);
    const end = start + length;
    if (end > wasm.length) throw damaged("it ends within a section");
    if (wasm[at] === IMPORT_SECTION) imports = { id: at, start, end };
    at = end;
  }
  if (imports === undefined)
    throw new Error("The .wasm has no imports to name");
  const { id, start, end } = imports;
  return Buffer.concat([
    wasm.subarray(0, id + 1),
    withLength(renamed(wasm.subarray(start, end), name)),
    wasm.subarray(end),
  ]);
}

/** The two files of one build, made to accept only each other. */
export function pair(wasm, glue) {
  const found = glue.match(GLUE_IMPORTS)?.length ?? 0;
  if (found !== 1) {
    throw new Error(`The glue has ${found} import objects, not 1`);
  }
  const name = `tl_${createHash("sha256").update(wasm).digest("hex").slice(0, 16)}`;
  return {
    wasm: renameImportModule(wasm, name),
    glue: glue.replace(GLUE_IMPORTS, `var imports={${name}:wasmImports}`),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [wasmPath, gluePath] = process.argv.slice(2);
  const paired = pair(readFileSync(wasmPath), readFileSync(gluePath, "utf8"));
  writeFileSync(wasmPath, paired.wasm);
  writeFileSync(gluePath, paired.glue);
}
