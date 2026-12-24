export function renameImportModule(
  wasm: Uint8Array,
  name: string,
): Buffer<ArrayBuffer>;
export function pair(
  wasm: Uint8Array,
  glue: string,
): { wasm: Buffer<ArrayBuffer>; glue: string };
