/**
 * The write protocol both binaries must implement.
 *
 * One constant for every loader path: the WASI host loader and each
 * Emscripten instantiation boundary (unified, buffer/forced, browser, Deno
 * compiled, auto fallback). Protocol 5 is the snapshot model: the write
 * boundary consumes a computed per-owner diff (`_owners`), never an intent
 * record.
 */
export const REQUIRED_WRITE_PROTOCOL = 5;

/** Throw unless the module reports a compatible write protocol. */
export function assertModuleWriteProtocol(
  module: unknown,
  backend: "wasi" | "emscripten",
): void {
  const probe = (module as { getWriteProtocol?: unknown } | null)
    ?.getWriteProtocol;
  const version =
    typeof probe === "function" ? (probe as () => unknown)() : undefined;
  if (typeof version !== "number" || version < REQUIRED_WRITE_PROTOCOL) {
    throw new Error(
      `The ${backend} binary implements write protocol ${String(version)}; ` +
        `this library requires ${REQUIRED_WRITE_PROTOCOL} or newer. ` +
        `Rebuild the Wasm binary or pass a current one`,
    );
  }
}
