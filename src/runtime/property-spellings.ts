/**
 * @fileoverview Hands a freshly loaded native module the table of each field's
 * spellings. Native code needs it to read a file with several tags: a field is
 * taken from the first tag that has it, under any spelling
 * (src/capi/taglib_property_spellings.h).
 */

import type { WasiModule } from "./wasi-adapter/types.ts";
import { PROPERTY_SPELLINGS } from "../constants/properties.ts";
import { taglibError } from "../errors/base.ts";
import { encodeMessagePack } from "../msgpack/encoder.ts";
import { WasmArena } from "./wasi-memory.ts";

/** Set up a module that was just loaded, and return it. */
export function withPropertySpellings<T extends WasiModule>(wasi: T): T {
  using arena = new WasmArena(wasi);
  const table = arena.allocBuffer(
    encodeMessagePack(Object.values(PROPERTY_SPELLINGS)),
  );
  if (wasi.tl_set_property_spellings(table.ptr, table.size) !== 0) {
    throw taglibError(
      "INITIALIZATION",
      "The Wasm file is of another version of TagLib-Wasm",
      {},
      { operation: "initialize" },
    );
  }
  return wasi;
}
