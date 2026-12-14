/**
 * Partial-save orchestration: re-read the complete source, replay the
 * mutating calls made on the partial handle against a fresh full handle, save
 * that, publish it transactionally, and then settle the edited handle onto the
 * rendered bytes.
 *
 * The recorded calls are the caller's own edits, so only what they changed is
 * written. A destination that differs from the source is allowed: the source
 * is read whole, so no byte is ever invented.
 */
import type { WasmFileHandle } from "../wasm.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { errorMessage, FileOperationError } from "../errors.ts";
import {
  type FileIdentity,
  readFileData,
  resolveFileIdentity,
  resolveTargetRelation,
  sameFileVersion,
} from "../utils/file.ts";
import { publishFile } from "../utils/publish.ts";
import {
  metadataFitsInHeader,
  trailerFitsInFooter,
} from "./metadata-extent.ts";
import type { Backing, WindowLayout } from "./persistence.ts";
import { sourceReadError } from "./open-handle.ts";
import {
  type RecordedEdit,
  replayEdits,
  unwrapRecordedHandle,
} from "./partial-edits.ts";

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
    `Cannot save a partially loaded file: ${origin} changed since it was opened, and replaying edits recorded against the old bytes would change this different file. Reopen it with { partial: false } and save again`,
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

/** Refuse a moved/replaced or modified source before reading into a handle. */
function verifyIdentity(backing: PartialBacking): void {
  const origin = backing.originPath;
  if (origin === undefined || backing.identity === undefined) return;
  const now = resolveFileIdentity(origin);
  // A missing source is reported by the read itself ("could not be re-read");
  // only a file that still exists but differs is "changed".
  if (now === undefined) return;
  if (!sameFileVersion(backing.identity, now)) {
    throw identityChangedError(origin);
  }
}

/** Refuse a source whose length changed, before any replay is applied. */
function verifySize(backing: PartialBacking, bytes: Uint8Array): void {
  const origin = backing.originPath;
  if (origin === undefined || bytes.length === backing.layout.totalSize) return;
  throw identityChangedError(origin);
}

/**
 * Replay the recorded edits on a fresh full handle, save it, and return the
 * bytes it rendered. Only partial handles need this: a full handle saves its
 * own live object directly.
 */
function renderReplay(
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

function withBaseline(
  backing: PartialBacking,
  windows: Windows,
  identity: FileIdentity | undefined,
): Backing {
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
 * Settle the edited handle onto the bytes just published. Edits recorded while
 * the async save was in flight follow the retired batch: they are replayed onto
 * the settled handle (and kept in the journal for a partial settlement).
 */
function settleAfterPublish(
  context: PartialSaveContext,
  batchLength: number,
  rendered: Uint8Array,
  same: boolean,
): Backing {
  const { backing, handle, target } = context;
  const windows = same
    ? windowsOf(rendered, backing.maxHeaderSize, backing.maxFooterSize)
    : undefined;
  const h = handle();
  const loaded =
    windows !== undefined
      ? h.loadPartial?.(concat(windows.head, windows.tail))
      : h.loadFromBuffer(rendered);
  if (loaded !== true) {
    throw new FileOperationError(
      "save",
      "The file was saved, but the live handle could not be reloaded from the rendered bytes",
      target,
    );
  }
  const remaining = backing.edits.slice(batchLength);
  backing.edits.length = 0;
  const origin = backing.originPath;
  const identity =
    origin !== undefined ? resolveFileIdentity(origin) : undefined;
  if (windows !== undefined) {
    // Replaying through the proxy records the remaining edits again, once.
    replayEdits(h, remaining);
    return withBaseline(backing, windows, identity);
  }
  replayEdits(unwrapRecordedHandle(h), remaining);
  return {
    kind: "full",
    pathBacked: false,
    ...(origin !== undefined ? { originPath: origin } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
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
  if (relation.relation === "changed") {
    throw identityChangedError(origin ?? target);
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
  // Snapshot the batch before the first await: edits made while this save is
  // in flight belong to the next save.
  const batch = backing.edits.slice();
  const fullBytes = await readSource(backing, target);
  verifySize(backing, fullBytes);

  const rendered = renderReplay(
    batch,
    context.createHandle,
    fullBytes,
    context.options,
    target,
  );
  await publishFile(target, rendered);
  return settleAfterPublish(context, batch.length, rendered, same);
}
