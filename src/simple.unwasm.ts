/**
 * `simple.workerd.ts` for Nitro, whose Wasm support has the condition `unwasm`. It starts an
 * imported Wasm file itself, unless the import says `?module`. Older Cloudflare tools do not
 * know that word, so only Nitro gets this file.
 *
 * @module simple/unwasm
 */

import wasmModule from "../build/taglib-web.wasm?module";
import { giveCompiledWasm } from "./runtime/compiled-wasm.ts";

giveCompiledWasm(wasmModule);

export * from "./simple.browser.ts";
