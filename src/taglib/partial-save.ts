/**
 * Partial-save orchestration: re-read the complete source, replay the
 * mutating calls made on the partial handle against a fresh full handle, save
 * that, and settle the edited handle to the rendered result.
 *
 * The recorded calls are the caller's own edits, so only what they changed is
 * written. A destination that differs from the source is allowed: the source
 * is read whole, so no byte is ever invented.
 */
import type { WasmFileHandle } from "../wasm.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { errorMessage, FileOperationError } from "../errors.ts";
import { getPlatformIO } from "../runtime/platform-io.ts";
import { readFileData } from "../utils/file.ts";
import {
  type FileIdentity,
  resolveFileIdentity,
  resolveTargetRelation,
  sameFileIdentity,
} from "../utils/file.ts";
import { writeFileData } from "../utils/write.ts";
import {
  metadataFitsInHeader,
  trailerFitsInFooter,
} from "./metadata-extent.ts";
import type { Backing, WindowLayout } from "./persistence.ts";
import { sourceReadError } from "./open-handle.ts";
import { type RecordedEdit, replayEdits } from "./partial-edits.ts";

type PartialBacking = Extract<Backing, { kind: "partial" }>;

export type PartialSaveContext = {
  handle: () => WasmFileHandle;
  backing: PartialBacking;
  target: string;
  options: SaveOptions | undefined;
  createHandle: (bytes: Uint8Array, partial: boolean) => WasmFileHandle;
};

type Windows = { head: Uint8Array; tail: Uint8Array; layout: WindowLayout };

function concat(head: Uint8Array, tail: Uint8Array): Uint8Array {
  if (tail.length === 0) return head;
  const out = new Uint8Array(head.length + tail.length);
  out.set(head, 0);
  out.set(tail, head.length);
  return out;
}

/** The source's windows over rendered bytes, or undefined when they no longer
 * provably contain the metadata (the handle then settles as a full image). */
function windowsOf(
  bytes: Uint8Array,
  maxHeaderSize: number,
  maxFooterSize: number,
): Windows | undefined {
  const headerSize = Math.min(maxHeaderSize, bytes.length);
  const footerSize = Math.min(maxFooterSize, bytes.length);
  if (bytes.length <= headerSize + footerSize) return undefined;
  const head = bytes.slice(0, headerSize);
  const tail = bytes.slice(bytes.length - footerSize);
  if (!metadataFitsInHeader(head, headerSize)) return undefined;
  if (!trailerFitsInFooter(tail, footerSize)) return undefined;
  return {
    head,
    tail,
    layout: {
      headSize: headerSize,
      tailStart: bytes.length - footerSize,
      totalSize: bytes.length,
    },
  };
}

function identityChangedError(origin: string): FileOperationError {
  return new FileOperationError(
    "write",
    `Cannot save a partially loaded file: ${origin} changed since it was opened, and combining the new file with the loaded regions would mix unrelated bytes. Reopen it with { partial: false } and save again`,
    origin,
  );
}

function sameFileError(
  origin: string,
  identity: FileIdentity | undefined,
): FileOperationError {
  const links = identity?.nlink ?? 1;
  return new FileOperationError(
    "write",
    `Cannot save a partially loaded file in place: ${origin} has ${links} hard links, and replacing it atomically would split them. Reopen it with { partial: false } to write through the original inode`,
    origin,
  );
}

async function readSource(
  backing: PartialBacking,
  target: string,
): Promise<Uint8Array> {
  if (backing.source === undefined) {
    throw new FileOperationError(
      "save",
      "Cannot save a partially loaded file: it has no re-readable source. Reopen it with { partial: false }",
      target,
    );
  }
  try {
    return await readFileData(backing.source);
  } catch (error) {
    throw sourceReadError(target, error);
  }
}

/** Refuse a moved/replaced source before anything is read into a handle. */
function verifyIdentity(backing: PartialBacking): void {
  const origin = backing.originPath;
  if (origin === undefined || backing.identity === undefined) return;
  const now = resolveFileIdentity(origin);
  // A missing source is reported by the read itself ("could not be re-read");
  // only a file that still exists but is a different inode is "changed".
  if (now === undefined) return;
  if (!sameFileIdentity(backing.identity, now)) {
    throw identityChangedError(origin);
  }
}

/** Refuse a source whose length changed, before any diff is computed. */
function verifySize(backing: PartialBacking, bytes: Uint8Array): void {
  const origin = backing.originPath;
  if (origin === undefined || bytes.length === backing.layout.totalSize) return;
  throw identityChangedError(origin);
}

/**
 * Replay the recorded edits on a fresh full handle, save it, and return the
 * bytes it rendered. Every save — full or partial — goes through this: the
 * source bytes are parsed fresh, the caller's own edits are replayed through
 * TagLib's setters, and TagLib renders the result.
 */
export function renderReplay(
  edits: readonly RecordedEdit[],
  createHandle: (bytes: Uint8Array, partial: boolean) => WasmFileHandle,
  fullBytes: Uint8Array,
  options: SaveOptions | undefined,
  target: string,
): Uint8Array {
  const fresh = createHandle(fullBytes, false);
  try {
    try {
      replayEdits(fresh, edits);
    } catch (error) {
      throw new FileOperationError(
        "save",
        `Cannot apply the recorded edits: ${errorMessage(error)}`,
        target,
        { cause: error },
      );
    }
    if (!fresh.save(options)) {
      throw new FileOperationError("save", "Failed to save changes", target);
    }
    const rendered = fresh.getBuffer();
    if (rendered.length === 0) {
      throw new FileOperationError(
        "save",
        "Save produced no file bytes",
        target,
      );
    }
    return rendered;
  } finally {
    fresh.destroy();
  }
}

/** Replace the source atomically: a verified temporary sibling, then rename. */
export async function publishInPlace(
  origin: string,
  bytes: Uint8Array,
): Promise<void> {
  const io = getPlatformIO();
  const token =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const temp = `${origin}.taglib-${token}.tmp`;
  try {
    await io.writeFile(temp, bytes);
    const written = await io.stat(temp);
    if (written.size !== bytes.length) {
      throw new FileOperationError(
        "write",
        `Partially loaded save produced ${written.size} bytes, expected ${bytes.length}`,
        origin,
      );
    }
    await io.rename(temp, origin);
  } catch (error) {
    await io.unlink(temp).catch(() => {});
    if (error instanceof FileOperationError) throw error;
    throw new FileOperationError(
      "write",
      `Cannot save a partially loaded file: ${errorMessage(error)}`,
      origin,
      { cause: error },
    );
  }
}

function withBaseline(backing: PartialBacking, windows: Windows): Backing {
  const identity =
    backing.originPath !== undefined
      ? resolveFileIdentity(backing.originPath)
      : undefined;
  return {
    kind: "partial",
    source: backing.source,
    layout: windows.layout,
    head: windows.head,
    tail: windows.tail,
    maxHeaderSize: backing.maxHeaderSize,
    maxFooterSize: backing.maxFooterSize,
    edits: backing.edits,
    ...(backing.originPath !== undefined
      ? { originPath: backing.originPath }
      : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

/**
 * Make the edited handle describe the bytes just rendered, and report the
 * window layout it settled to (undefined when it settled as a full image).
 */
function settleHandle(
  context: PartialSaveContext,
  rendered: Uint8Array,
): Windows | undefined {
  const { backing, handle, target } = context;
  const windows = windowsOf(
    rendered,
    backing.maxHeaderSize,
    backing.maxFooterSize,
  );
  const loaded =
    windows !== undefined
      ? handle().loadPartial?.(concat(windows.head, windows.tail))
      : handle().loadFromBuffer(rendered);
  if (loaded !== true) {
    throw new FileOperationError(
      "save",
      "The file was saved, but the live handle could not be reloaded from the rendered bytes",
      target,
    );
  }
  return windows;
}

/** The backing after the save, once the destination already holds `rendered`. */
function rebase(
  backing: PartialBacking,
  windows: Windows | undefined,
  same: boolean,
): Backing {
  if (same && windows !== undefined) return withBaseline(backing, windows);
  if (same) {
    const origin = backing.originPath;
    const identity =
      origin !== undefined ? resolveFileIdentity(origin) : undefined;
    return {
      kind: "full",
      pathBacked: false,
      edits: backing.edits,
      ...(origin !== undefined ? { originPath: origin } : {}),
      ...(identity !== undefined ? { identity } : {}),
    };
  }
  // A save-as never moved the baseline: the source is untouched, and the
  // handle now describes the destination's rendered representation.
  return backing;
}

export async function savePartial(
  context: PartialSaveContext,
): Promise<Backing> {
  const { backing, target } = context;
  const origin = backing.originPath;
  const relation =
    origin !== undefined
      ? resolveTargetRelation(origin, backing.identity, target)
      : ({ relation: "different" } as const);
  if (relation.relation === "indeterminate") {
    throw new FileOperationError(
      "write",
      `Cannot determine whether the save destination is the source file: ${relation.reason}. Refusing to guess, because writing the wrong one can leave the live handle describing a replaced file`,
      target,
    );
  }
  const same = relation.relation === "same";
  if (same) {
    // An atomic replacement would split a hard-linked source; refuse before
    // any read or write. The hard links must be discovered from a real stat.
    const nlink = relation.identity?.nlink ?? backing.identity?.nlink ?? 1;
    if (nlink > 1) {
      throw sameFileError(
        origin ?? target,
        relation.identity ?? backing.identity,
      );
    }
  }

  // A moved or replaced source is refused loudly, before any mutation.
  verifyIdentity(backing);
  const fullBytes = await readSource(backing, target);
  verifySize(backing, fullBytes);

  const rendered = renderReplay(
    backing.edits,
    context.createHandle,
    fullBytes,
    context.options,
    target,
  );
  if (same && origin !== undefined) await publishInPlace(origin, rendered);
  else await writeFileData(target, rendered);
  const windows = settleHandle(context, rendered);
  if (same) backing.edits.length = 0;
  return rebase(backing, windows, same);
}
