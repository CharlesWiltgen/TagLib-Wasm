/**
 * Partial-save orchestration: re-read the complete source, replay the
 * mutating calls made on the partial handle against a fresh full handle, save
 * that, write it into the file, and then settle the edited handle onto the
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
import {
  fileChanged,
  fileError,
  identityUnavailable,
} from "../errors/file-error.ts";
import { savedButUnusable, saveRefused } from "../errors/save-error.ts";
import { readFileData, resolveTargetRelation } from "../utils/file.ts";
import type { FileIdentity } from "../utils/file-identity.ts";
import {
  bytesContent,
  commitContent,
  publicationExpectation,
} from "../utils/publish.ts";
import type { SaveDestination } from "../utils/save-destinations.ts";
import {
  metadataFitsInHeader,
  partialGeometryAvailable,
  trailerFitsInFooter,
} from "./metadata-extent.ts";
import type { Backing, SaveOutcome, WindowLayout } from "./persistence.ts";
import { renderSave } from "./persistence.ts";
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

/** The recorded edits belong to the bytes that were opened, not to other ones. */
const changedSinceOpened = (path: string) =>
  fileChanged(path, "It changed since it was opened", "save");

async function readSource(
  backing: PartialBacking,
  target: string,
): Promise<Uint8Array> {
  const { source, identity } = backing;
  if (source === undefined) {
    throw saveRefused(
      "partial-load",
      "The file was opened in part, and the rest cannot be read. Open it with { partial: false }",
      target,
    );
  }
  // A File owns its bytes: there is no path that another program could change.
  if (typeof source === "string" && identity === undefined) {
    throw identityUnavailable(backing.originPath ?? source, "save");
  }
  return readFileData(source, identity);
}

/** Refuse a source whose length changed, before any replay is applied. */
function verifySize(backing: PartialBacking, bytes: Uint8Array): void {
  const origin = backing.originPath;
  if (origin === undefined || bytes.length === backing.layout.totalSize) return;
  throw changedSinceOpened(origin);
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
    replayEdits(fresh, edits);
    try {
      return renderSave(fresh, options, target);
    } catch (error) {
      // The save of the copy may have written part of it, and the live handle
      // settles like that of a full save. A refusal leaves both as they were.
      if (!fresh.isValid()) liveHandle.invalidate?.();
      throw error;
    }
  } catch (error) {
    throw fileError(error, { operation: "save", path: target });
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
    throw savedButUnusable("an earlier save had failed", target);
  }
  // The settled handle keeps the class it was opened with (slice 1b):
  // reselecting over the rendered bytes could pick another writer.
  const nativeClass = raw.nativeClass?.();
  const goOn = (failure: string, step: () => boolean | void): void => {
    let cause: unknown;
    try {
      if (step() !== false) return;
    } catch (error) {
      cause = error;
    }
    throw savedButUnusable(failure, target, cause);
  };
  goOn(
    "the open file could not go on from what was saved",
    () =>
      (windows !== undefined
        ? raw.loadPartialLike?.(
            windows.head,
            windows.tail,
            windows.layout.totalSize,
            nativeClass,
          )
        : raw.loadFromBufferLike?.(rendered, nativeClass)) ?? false,
  );
  goOn("the edits made during the save could not be made again", () =>
    replayEdits(raw, remaining),
  );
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
    throw relation.error;
  }
  if (relation.relation === "changed") {
    throw changedSinceOpened(origin ?? target);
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
    const committedIdentity = commitContent(
      target,
      bytesContent(rendered),
      expectation,
    );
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
