/**
 * @fileoverview The functions of the C++ code (src/capi/taglib_live_wasi.cpp), the same
 * ones in both backends, as JavaScript calls them.
 */

import type { WasiModule } from "./wasi-adapter/types.ts";
import { taglibError } from "../errors/base.ts";
import { unexpectedError } from "../errors/unexpected-error.ts";
import { UTF8_DECODER } from "../utils/utf8.ts";

/** These give a status, a handle, or a number of another kind. */
const NUMBER_FUNCTIONS = [
  "tl_get_last_error_code",
  "tl_clear_error",
  "tl_set_property_spellings",
  "tl_live_open_buffer",
  "tl_live_open_buffer_like",
  "tl_live_open_window",
  "tl_live_open_window_like",
  "tl_live_open_path",
  "tl_live_content_size",
  "tl_live_copy_content",
  "tl_live_settle_source",
  "tl_live_is_valid",
  "tl_live_invalidate",
  "tl_live_is_mp4",
  "tl_live_dispose",
  "tl_live_handle_count",
  "tl_live_apply_write",
  "tl_live_set_pictures",
  "tl_live_holds",
  "tl_live_save",
] as const satisfies readonly (keyof WasiModule)[];

/** These give a place in memory or a size, which can be past 2 GB. */
const PLACE_FUNCTIONS = [
  "tl_get_last_error",
  "tl_live_input",
  "tl_live_content_ranges",
  "tl_live_get_state",
  "tl_live_set_properties",
  "tl_live_get_id3v2_frames",
  "tl_live_strip_id3",
  "tl_live_buffer_size",
  "tl_live_buffer_ptr",
] as const satisfies readonly (keyof WasiModule)[];

type GuestFunctions = Pick<
  WasiModule,
  | (typeof NUMBER_FUNCTIONS)[number]
  | (typeof PLACE_FUNCTIONS)[number]
  | "tl_version"
  | "tl_file_extensions"
  | "malloc"
  | "free"
  | "memory"
>;

type GuestFunction = (...args: number[]) => number;

/**
 * The function `name` of the module. What it throws is a trap, or an exception that the C++
 * code did not catch: this is the one place that makes our error of it.
 */
function numberFunction(
  exported: (name: string) => unknown,
  name: string,
): GuestFunction {
  const call = exported(name);
  if (typeof call !== "function") {
    throw taglibError(
      "INITIALIZATION",
      `The Wasm file has no function ${name}, so it is of another version of TagLib-Wasm`,
      {},
      { operation: "initialize" },
    );
  }
  return (...args) => {
    try {
      return (call as GuestFunction)(...args);
    } catch (error) {
      throw unexpectedError(error, name);
    }
  };
}

/** Wasm hands over every whole number as a signed one. */
function placeFunction(
  exported: (name: string) => unknown,
  name: string,
): GuestFunction {
  const call = numberFunction(exported, name);
  return (...args) => call(...args) >>> 0;
}

/** Read a NUL-terminated string from guest memory at `ptr`. */
function readCString(memory: WebAssembly.Memory, ptr: number): string {
  if (!ptr) return "";
  const u8 = new Uint8Array(memory.buffer);
  return UTF8_DECODER.decode(u8.slice(ptr, u8.indexOf(0, ptr)));
}

/** The functions of a module that gives its own by name with `exported`. */
export function guestFunctions(
  memory: WebAssembly.Memory,
  exported: (name: string) => unknown,
): GuestFunctions {
  const version = placeFunction(exported, "tl_version");
  const extensions = placeFunction(exported, "tl_file_extensions");
  return {
    ...(Object.fromEntries([
      ...NUMBER_FUNCTIONS.map((name) => [name, numberFunction(exported, name)]),
      ...PLACE_FUNCTIONS.map((name) => [name, placeFunction(exported, name)]),
    ]) as unknown as GuestFunctions),
    tl_version: () => readCString(memory, version()),
    tl_file_extensions: () => readCString(memory, extensions()),
    malloc: placeFunction(exported, "tl_malloc"),
    free: numberFunction(exported, "tl_free"),
    memory,
  };
}
