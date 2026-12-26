import { VERSION } from "../version.ts";

/**
 * Where a Workers entry (`*.workerd.ts`, `*.unwasm.ts`) leaves the module that Cloudflare compiled, for the
 * browser bundle beside it. The two are separate files, and what a bundle exports is public,
 * so the place is a global; its name has the version, because another version of the library
 * in the same Worker has another Wasm file.
 */
const PLACE = Symbol.for(`taglib-wasm@${VERSION} compiled Wasm`);

const place = globalThis as { [PLACE]?: WebAssembly.Module | undefined };

export function giveCompiledWasm(module: WebAssembly.Module | undefined): void {
  place[PLACE] = module;
}

export const compiledWasm = (): WebAssembly.Module | undefined => place[PLACE];
