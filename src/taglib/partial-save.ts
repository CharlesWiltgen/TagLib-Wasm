/**
 * Partial-save orchestration: re-read the complete source, replay the
 * mutating calls made on the partial handle against a fresh full handle, save
 * that, publish it transactionally, and then settle the edited handle onto the
 * rendered bytes.
 *
 * Settlement keeps the handle partial only when the rendered bytes' own windows
 * still establish the geometry and trailer state; otherwise it promotes to a
 * full buffer backing and retires the edit journal.
 *
 * The recorded calls are the caller's own edits, so only what they changed is
 * written. A destination that differs from the source is allowed: the source
 * is read whole, so no byte is ever invented.
 */
import type { WasmFileHandle } from "../wasm.ts";
import type { SaveOptions } from "../types/save-options.ts";
import { errorMessage, FileOperationError } from "../errors.ts";
import { readFileData, resolveTargetRelation } from "../utils/file.ts";
import {
  FileIdentityChangedError,
  type FileIdentity,
} from "../utils/file-identity.ts";
import { commitBytesSync, publicationExpectation } from "../utils/publish.ts";
import type { SaveDestination } from "../utils/save-destinations.ts";
import {
  metadataFitsInHeader,
  partialGeometryAvailable,
  trailerFitsInFooter,
} from "./metadata-extent.ts";
import type { Backing, SaveOutcome, WindowLayout } from "./persistence.ts";
import { sourceReadError } from "./open-handle.ts";
import { renderFailure, runRender } from "./persistence.ts";
import {
  type RecordedEdit,
  replayEdits,
  retireRecording,
  unwrapRecordedHandle,
} from "./partial-edits.ts";

type PartialBacking = Extract<Backing, { kind: "partial" }>;

export type PartialSaveContext = {
  handle: () => WasmFileHandle;
  backing: PartialBacking;
  target: string;
  options: SaveOptions | undefined;
  createHandle: (bytes: Uint8Array) => WasmFileHandle;
  /** The destination, noted at the public operation's entry. */
  destination?: SaveDestination;
};

type Windows = { head: Uint8Array; tail: Uint8Array; layout: WindowLayout };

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
  if (!partialGeometryAvailable(head, tail, footerSize, bytes.length)) {
    return undefined;
  }
  if (!trailerFitsInFooter(tail, footerSize)) return undefined;
  return { head, tail, layout: { totalSize: bytes.length } };
}

function identityChangedError(origin: string): FileOperationError {
  return new FileOperationError(
    "write",
    `Cannot save a partially loaded file: ${origin} changed since it was opened, and replaying edits recorded against the old bytes would change this different file. Reopen it with { partial: false } and save again`,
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
  if (typeof backing.source === "string") {
    const origin = backing.originPath ?? backing.source;
    if (backing.identity === undefined) {
      throw new FileOperationError(
        "save",
        `Cannot save a partially loaded file: cannot establish the file identity for ${origin}. Nothing was written`,
        target,
      );
    }
    try {
      return await readFileData(backing.source, backing.identity);
    } catch (error) {
      if (error instanceof FileIdentityChangedError) {
        throw identityChangedError(origin);
      }
      throw sourceReadError(target, error);
    }
  }
  // A File source owns its bytes: there is no pathname to race.
  try {
    return await readFileData(backing.source);
  } catch (error) {
    throw sourceReadError(target, error);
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
  createHandle: (bytes: Uint8Array) => WasmFileHandle,
  fullBytes: Uint8Array,
  options: SaveOptions | undefined,
  target: string,
  liveHandle: WasmFileHandle,
): Uint8Array {
  const fresh = createHandle(fullBytes);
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
    const outcome = runRender(fresh, options);
    if (outcome.status === "refused") {
      // A refusal wrote nothing: the live handle stays valid and unchanged.
      throw renderFailure(outcome, target);
    }
    if (outcome.status === "failed") {
      // Rendering started and failed: the live handle may be out of sync with
      // the source, so it settles invalid like any failed render.
      liveHandle.invalidate?.();
      throw renderFailure(outcome, target);
    }
    let rendered: Uint8Array;
    try {
      rendered = fresh.getBuffer();
    } catch (error) {
      liveHandle.invalidate?.();
      throw error;
    }
    if (rendered.length === 0) {
      liveHandle.invalidate?.();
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
  layout: WindowLayout,
  identity: FileIdentity | undefined,
): Backing {
  return {
    kind: "partial",
    source: backing.source,
    layout,
    maxHeaderSize: backing.maxHeaderSize,
    maxFooterSize: backing.maxFooterSize,
    edits: backing.edits,
    ...(backing.originPath !== undefined
      ? { originPath: backing.originPath }
      : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

type Settlement = {
  readonly windows: Windows | undefined;
  readonly remaining: readonly RecordedEdit[];
  readonly batchLength: number;
  readonly rendered: Uint8Array;
  readonly inPlace: boolean;
  readonly committedIdentity: FileIdentity;
};

/**
 * Settle the edited handle onto the bytes just published. Edits recorded while
 * the async save was in flight follow the retired batch: they are replayed onto
 * the settled handle, and the retired batch leaves the journal only once the
 * transition has succeeded. A failure here invalidates the live handle.
 */
function settleAfterPublish(
  context: PartialSaveContext,
  settlement: Settlement,
): Backing {
  const { backing, handle, target } = context;
  const {
    windows,
    remaining,
    batchLength,
    rendered,
    inPlace,
    committedIdentity,
  } = settlement;
  const raw = unwrapRecordedHandle(handle());
  if (!raw.isValid()) {
    throw new FileOperationError(
      "save",
      "The file was saved, but the live handle is invalid and cannot be reloaded",
      target,
    );
  }
  // The settled handle keeps the class it was opened with (slice 1b):
  // reselecting over the rendered bytes could pick another writer.
  const nativeClass = raw.nativeClass?.();
  const loaded =
    windows !== undefined
      ? raw.loadPartialLike?.(
          windows.head,
          windows.tail,
          windows.layout.totalSize,
          nativeClass,
        )
      : raw.loadFromBufferLike?.(rendered, nativeClass);
  if (loaded !== true) {
    throw new FileOperationError(
      "save",
      "The file was saved, but the live handle could not be reloaded from the rendered bytes",
      target,
    );
  }
  try {
    replayEdits(raw, remaining);
  } catch (error) {
    throw new FileOperationError(
      "save",
      `The file was saved, but the edits recorded during the save could not be re-applied: ${errorMessage(error)}`,
      target,
      { cause: error },
    );
  }
  // Retire only the captured batch prefix: edits recorded during publication
  // remain journaled and were just replayed onto the settled handle.
  backing.edits.splice(0, batchLength);
  const origin = backing.originPath;
  const identity = inPlace ? committedIdentity : backing.identity;
  if (windows !== undefined) {
    return withBaseline(backing, windows.layout, identity);
  }
  // A promoted handle is full-backed: retire the recording journal in place
  // so every facade over the proxy observes the transition and stops
  // accumulating snapshots.
  retireRecording(handle());
  return {
    kind: "full",
    pathBacked: false,
    ...(origin !== undefined ? { originPath: origin } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

export async function savePartial(
  context: PartialSaveContext,
): Promise<SaveOutcome> {
  const { backing, target } = context;
  const origin = backing.originPath;
  const relation = resolveTargetRelation(origin, backing.identity, target);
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
  const expectation =
    context.destination?.expectation() ??
    publicationExpectation(relation, backing.identity, target);

  // Snapshot the batch before the first await: edits made while this save is
  // in flight belong to the next save.
  const batch = backing.edits.slice();
  const fullBytes = await readSource(backing, target);
  // The descriptor-bound read already verified the source generation before
  // and after the read; check the rendered size before replaying edits.
  verifySize(backing, fullBytes);

  const rendered = renderReplay(
    batch,
    context.createHandle,
    fullBytes,
    context.options,
    target,
    context.handle(),
  );
  // Once bytes are rendered, any failure invalidates the live handle.
  try {
    const windows = same
      ? windowsOf(rendered, backing.maxHeaderSize, backing.maxFooterSize)
      : undefined;
    const committedIdentity = commitBytesSync(target, rendered, expectation);
    context.destination?.committed(committedIdentity);
    // Take the remaining edits after publication completes: edits recorded
    // while the publication was suspended belong to the next batch.
    const remaining = backing.edits.slice(batch.length);
    const settled = settleAfterPublish(context, {
      windows,
      remaining,
      batchLength: batch.length,
      rendered,
      inPlace: same,
      committedIdentity,
    });
    return { backing: settled, committedIdentity };
  } catch (error) {
    unwrapRecordedHandle(context.handle()).invalidate?.();
    throw error;
  }
}
