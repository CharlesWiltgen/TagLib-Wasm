/**
 * Full-file reconstruct used by `saveToFile` for the two cases where the
 * editing handle does not itself hold the complete file bytes: an Emscripten
 * partial load, and the WASI path-mode "save as". Both must produce a complete
 * file at the target without mutating the editing handle's source in place.
 */
import type { FileHandle, TagLibModule, WasmFileHandle } from "../wasm.ts";
import { FileOperationError, InvalidFormatError } from "../errors.ts";
import { readFileData } from "../utils/file.ts";
import { writeFileData } from "../utils/write.ts";
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";
import { replayWriteRecord } from "./write-record/index.ts";
import type { SaveOptions } from "../types/save-options.ts";

/**
 * Reload the full file from `source` into a fresh handle, apply the editing
 * handle's state, save, and write the result to `targetPath`. Returns the
 * committed bytes so an in-place caller can adopt them as its new baseline.
 *
 * `onBaseline` receives the exact pre-attempt source bytes (before any
 * destination write), letting an in-place caller preserve them as the
 * independently recoverable baseline a failed generic I/O write must not take
 * from it (plan §B3.7).
 */
export async function saveViaFreshHandle(
  module: TagLibModule,
  editing: FileHandle,
  source: string | Uint8Array | ArrayBuffer | File,
  targetPath: string,
  options?: SaveOptions,
  onBaseline?: (bytes: Uint8Array) => void,
): Promise<Uint8Array> {
  const rawFullHandle = module.createFileHandle();
  const fullFileHandle: WasmFileHandle = module.isWasi
    ? (rawFullHandle as WasmFileHandle) // WASI raw == library-owned (taglib-0te)
    : wrapEmbindHandle(rawFullHandle as unknown as EmbindFileHandle);
  try {
    {
      // Scope the source bytes so they can be GC'd after the copy to the Wasm
      // heap, reducing peak memory from 3x to 2x file size.
      const data = await readFileData(source);
      onBaseline?.(data);
      if (!fullFileHandle.loadFromBuffer(data)) {
        throw new InvalidFormatError(
          "Failed to load full audio file for saving",
        );
      }
    }
    // Replay the pending-write record the setters captured. Nothing here may
    // read a value back from the editing handle: a getter cannot represent a
    // write the read API never exposed (structure captured at the setter).
    replayWriteRecord(fullFileHandle, editing.getWriteRecord());
    if (!fullFileHandle.save(options)) {
      throw new FileOperationError(
        "save",
        "Failed to save changes to full file",
      );
    }
    const saved = fullFileHandle.getBuffer().slice();
    await writeFileData(targetPath, saved);
    return saved;
  } finally {
    fullFileHandle.destroy();
  }
}
