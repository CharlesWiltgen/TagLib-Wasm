import { createTagLib, loadTagLibModule } from "../../dist/index.browser.js";

/**
 * Decode a base64 binding into bytes.
 * @param {string} value
 * @returns {Uint8Array}
 */
function bytesFromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Prove the package loads and reads tags inside workerd.
 *
 * `mode` selects the wasm URL the loader fetches:
 *   stream   — Content-Type: application/wasm (streaming compile)
 *   fallback — wrong MIME (Emscripten must fall back to ArrayBuffer)
 *   error    — garbage bytes (must reject, not crash the isolate)
 */
export default {
  async fetch(request, env) {
    const mode = new URL(request.url).searchParams.get("mode") ?? "stream";
    const path =
      mode === "fallback"
        ? "wrong-mime"
        : mode === "error"
          ? "garbage"
          : "wasm";

    try {
      const module = await loadTagLibModule({
        wasmUrl: `${env.WASM_BASE}/${path}`,
        forceWasmType: "emscripten",
      });
      const taglib = await createTagLib(module);
      const file = await taglib.open(bytesFromBase64(env.FIXTURE_B64));
      try {
        return Response.json({
          mode,
          ok: true,
          title: file.tag().title,
          artist: file.tag().artist,
        });
      } finally {
        file.dispose();
      }
    } catch (error) {
      return Response.json({
        mode,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
