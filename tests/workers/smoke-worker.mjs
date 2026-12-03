import taglibWasm from "../../dist/taglib-web.wasm";
import { TagLib } from "../../dist/index.browser.js";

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
 * `taglibWasm` is a static import: workerd compiles it at upload time, so the
 * Emscripten backend uses `instantiateWasm` instead of runtime compilation
 * (which workerd rejects). This is the Cloudflare Workers path.
 */
export default {
  async fetch(_request, env) {
    try {
      const taglib = await TagLib.initialize({
        wasmModule: taglibWasm,
        forceWasmType: "emscripten",
      });
      const file = await taglib.open(bytesFromBase64(env.FIXTURE_B64));
      try {
        return Response.json({
          ok: true,
          title: file.tag().title,
          artist: file.tag().artist,
        });
      } finally {
        file.dispose();
      }
    } catch (error) {
      return Response.json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
