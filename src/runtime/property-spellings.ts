/**
 * @fileoverview Hands a freshly loaded native module the table of each field's
 * spellings. Native code needs it to read a file with several tags: a field is
 * taken from the first tag that has it, under any spelling
 * (src/capi/taglib_property_spellings.h).
 */

import type { TagLibModule } from "../wasm.ts";
import type { WasiModule } from "./wasi-adapter/types.ts";
import { PROPERTY_SPELLINGS } from "../constants/properties.ts";
import { TagLibInitializationError } from "../errors/classes.ts";
import { encodeMessagePack } from "../msgpack/encoder.ts";
import { WasmArena } from "./wasi-memory.ts";

function spellingsTable(): Uint8Array {
  return encodeMessagePack(Object.values(PROPERTY_SPELLINGS));
}

function assertTaken(taken: boolean, backend: string): void {
  if (taken) return;
  throw new TagLibInitializationError(
    `The ${backend} module did not take the property spellings table. Rebuild it, so that it matches this version of the library`,
  );
}

/** Set up a module made by the Emscripten factory, and return it. */
export function withPropertySpellings(module: TagLibModule): TagLibModule {
  assertTaken(
    module.setPropertySpellings?.(spellingsTable()) === true,
    "Emscripten",
  );
  return module;
}

/** Set up a WASI module, and return it. */
export function withWasiPropertySpellings<T extends WasiModule>(wasi: T): T {
  using arena = new WasmArena(wasi);
  const table = arena.allocBuffer(spellingsTable());
  assertTaken(
    wasi.tl_set_property_spellings(table.ptr, table.size) === 0,
    "WASI",
  );
  return wasi;
}
