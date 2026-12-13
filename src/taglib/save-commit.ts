/**
 * The one save-commit coordinator and the one committed baseline
 * (architecture change 2, taglib-kabx.2).
 *
 * Both save APIs select the baseline held here, render the captured
 * pending-write record independently on a fresh handle, commit the destination,
 * and only then settle the editing handle:
 *
 * - `save()` commits to the editing handle's own storage: a WASI path-mode
 *   handle writes its native path (no full read), every other handle adopts
 *   the rendered bytes.
 * - `saveToFile(path)` writes `path`; only an in-place destination (same
 *   device/inode as the source, or the same spelling) settles the edit.
 *
 * A different-destination save-as never settles the editing handle and never
 * advances its baseline. A committed output is preserved independently of the
 * reload that refreshes the read projection: a failed adoption keeps the
 * rendered bytes as the next save's baseline and invalidates the stale reads.
 */

import type { TagLibModule, WasmFileHandle } from "../wasm.ts";
import { FileOperationError, InvalidFormatError } from "../errors.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";
import { replayWriteRecord, type WriteRecord } from "./write-record/index.ts";
import { commitDestination, materializeSource } from "./save-reconstruct.ts";

/** The latest successfully committed source: bytes, or the file it lives in. */
export type CommittedSource = string | Uint8Array | ArrayBuffer | File;

/** The wrapper every render target needs: a fresh handle for the backend. */
function createRenderHandle(module: TagLibModule): WasmFileHandle {
  const raw = module.createFileHandle();
  return module.isWasi
    ? (raw as unknown as WasmFileHandle) // WASI raw == library-owned (taglib-0te)
    : wrapEmbindHandle(raw as unknown as EmbindFileHandle);
}

/**
 * Render the captured record on a fresh handle derived from `bytes`. Nothing
 * here reads the editing handle: a getter cannot represent a write the read
 * API never exposed. Returns null when the native save reports failure (the
 * caller keeps the record for a retry).
 */
function renderWrites(
  module: TagLibModule,
  bytes: Uint8Array,
  record: WriteRecord,
  options?: SaveOptions,
): Uint8Array | null {
  const handle = createRenderHandle(module);
  try {
    if (!handle.loadFromBuffer(bytes)) {
      throw new InvalidFormatError("Failed to load full audio file for saving");
    }
    replayWriteRecord(handle, record);
    if (!handle.save(options)) return null;
    // WASI returns its own state buffer; Embind copies out of the Wasm heap.
    // The handle is destroyed below and never mutated afterwards, so the
    // reference is the committed output.
    return handle.getBuffer();
  } finally {
    handle.destroy();
  }
}

/**
 * One committed baseline + one commit transition. `AudioFileImpl` owns one of
 * these per open handle; nothing else may derive a save baseline.
 */
export class SaveCommitCoordinator {
  readonly #module: TagLibModule;
  readonly #handle: WasmFileHandle;
  readonly #sourcePath: string | undefined;
  /** THE baseline every save renders from and advances. */
  #baseline: CommittedSource;

  constructor(
    module: TagLibModule,
    handle: WasmFileHandle,
    originalSource: CommittedSource | undefined,
    sourcePath: string | undefined,
  ) {
    this.#module = module;
    this.#handle = handle;
    this.#sourcePath = sourcePath;
    this.#baseline = originalSource ?? sourcePath ?? handle.getBuffer();
  }

  /**
   * `save()`: commit to the editing handle's own storage. A WASI path-mode
   * handle writes its native path (the handle's storage IS the path); every
   * other handle renders from the baseline bytes and adopts the output.
   */
  save(options?: SaveOptions): boolean {
    if (this.#handle.isPathMode?.() === true) {
      return this.#commitNativePath(options);
    }
    const saved = renderWrites(
      this.#module,
      this.#localBaselineBytes(),
      this.#handle.getWriteRecord(),
      options,
    );
    if (saved === null) return false;
    this.#commitAndSettle(saved);
    return true;
  }

  /** `saveToFile()`: commit to `targetPath`, settling only when in place. */
  async saveToFile(targetPath: string, options?: SaveOptions): Promise<void> {
    const inPlace = await this.#isSameSource(targetPath);
    // The exact pre-attempt bytes are the independently recoverable baseline
    // an in-place I/O failure must not take from the caller (§B3.7).
    let preAttempt: Uint8Array | undefined;
    const bytes = await materializeSource(
      this.#baseline,
      inPlace ? (data) => (preAttempt = data) : undefined,
    );
    const saved = renderWrites(
      this.#module,
      bytes,
      this.#handle.getWriteRecord(),
      options,
    );
    if (saved === null) {
      throw new FileOperationError(
        "save",
        "Failed to save changes to full file",
        targetPath,
      );
    }
    try {
      await commitDestination(targetPath, saved);
    } catch (error) {
      if (preAttempt !== undefined) this.#baseline = preAttempt;
      throw error;
    }
    // Different-destination save-as never settles and never advances the
    // baseline: a later save still layers on the original source.
    if (!inPlace) return;
    this.#commitAndSettle(saved, targetPath);
  }

  /**
   * Settlement transition: the destination already committed. Advance the
   * baseline FIRST (the output is the commit, whether or not the reload
   * succeeds), drop exactly the captured edits, then refresh the read
   * projection. A failed refresh invalidates the stale reads and reports.
   */
  #commitAndSettle(saved: Uint8Array, path?: string): void {
    this.#baseline = saved;
    this.#handle.settlePendingState?.();
    const adopted = this.#handle.adoptCommitted?.(saved) ?? false;
    if (adopted) return;
    throw new FileOperationError(
      "save",
      "The file was saved, but reloading the committed bytes failed: the committed edits are not replayed. Reopen the file to continue",
      path,
    );
  }

  /**
   * A native path-mode save is itself the render+commit of its stored path;
   * no bytes are held in the handle, so the path stays the baseline. A
   * post-write reload failure still preserves the committed destination.
   */
  #commitNativePath(options?: SaveOptions): boolean {
    try {
      const ok = this.#handle.save(options);
      if (ok) this.#baseline = this.#sourcePath ?? this.#baseline;
      return ok;
    } catch (error) {
      // The WASI handle records the path once the native write landed, so a
      // reload failure after the commit still advances the baseline.
      const committed = this.#handle.lastCommittedPath?.();
      if (committed !== null && committed !== undefined) {
        this.#baseline = this.#sourcePath ?? committed;
      }
      throw error;
    }
  }

  /** The bytes a local commit renders from: the baseline when it is bytes. */
  #localBaselineBytes(): Uint8Array {
    const baseline = this.#baseline;
    if (baseline instanceof Uint8Array) return baseline;
    if (baseline instanceof ArrayBuffer) return new Uint8Array(baseline);
    // A path- or File-opened non-path-mode handle holds the loaded bytes; the
    // baseline was that same source until a prior commit replaced it.
    const held = this.#handle.getBuffer();
    if (held.length > 0) return held;
    throw new FileOperationError(
      "save",
      "No source data available to save from",
      this.#sourcePath,
    );
  }

  /**
   * Whether the destination is the editing handle's own source file. Identity,
   * not string equality: equivalent relative/absolute spellings, symlinks and
   * hard links settle in place (device/inode from the platform provider).
   */
  async #isSameSource(targetPath: string): Promise<boolean> {
    const source = this.#sourcePath;
    if (source === undefined) return false;
    if (targetPath === source) return true;
    const io = getPlatformIO();
    if (io.identity === undefined) return false;
    try {
      const [target, current] = await Promise.all([
        io.identity(targetPath),
        io.identity(source),
      ]);
      return target === current;
    } catch {
      return false;
    }
  }
}
