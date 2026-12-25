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
import { isTagLibError } from "../errors/base.ts";
import { fileError, identityUnavailable } from "../errors/file-error.ts";
import { savedButUnusable, saveRefused } from "../errors/save-error.ts";
import { readFileData } from "../utils/file.ts";
import type { FileIdentity } from "../utils/file-identity.ts";
import { bytesContent, commitContent } from "../utils/publish.ts";
import type { SaveDestination } from "../utils/save-destinations.ts";
import {
  metadataFitsInHeader,
  partialGeometryAvailable,
  trailerFitsInFooter,
} from "./metadata-extent.ts";
import type { Backing, WindowLayout } from "./persistence.ts";
import { renderSave, runSave, saveTarget } from "./persistence.ts";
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

/** All of a file that was opened in part, or undefined where it cannot be read again. */
export async function readSource(
  backing: PartialBacking,
  operation: string,
): Promise<Uint8Array | undefined> {
  const { source, identity } = backing;
  if (source === undefined) return undefined;
  // A File owns its bytes: there is no path that another program could change.
  if (typeof source === "string" && identity === undefined) {
    throw identityUnavailable(backing.originPath ?? source, operation);
  }
  return readFileData(source, identity);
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
): Uint8Array {
  const fresh = createHandle(fullBytes);
  try {
    replayEdits(fresh, edits);
    return renderSave(fresh, options, target);
  } catch (cause) {
    const error = fileError(cause, { operation: "save", path: target });
    // Only the copy is lost. The open file has its edits, and nothing was written.
    throw isTagLibError(error, "SAVE_FAILED", "HANDLE_INVALIDATED")
      ? saveRefused(
          "unsafe-content",
          "Its new content could not be made",
          target,
          cause,
          "content-not-made",
        )
      : error;
  } finally {
    fresh.destroy();
  }
}

type Settlement = {
  readonly windows: Windows | undefined;
  readonly remaining: readonly RecordedEdit[];
  readonly batchLength: number;
  readonly rendered: Uint8Array;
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
  const { windows, remaining, batchLength, rendered } = settlement;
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
  const { identity } = backing;
  if (windows !== undefined) {
    return { ...backing, layout: windows.layout };
  }
  // A promoted handle is full-backed: retire the recording journal in place
  // so every facade over the proxy observes the transition and stops
  // accumulating snapshots.
  retireRecording(handle());
  return {
    kind: "full",
    ...(origin !== undefined ? { originPath: origin } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

export async function savePartial(
  context: PartialSaveContext,
): Promise<Backing> {
  const { backing, target } = context;
  const raw = unwrapRecordedHandle(context.handle());
  const { inPlace, ...saved } = saveTarget(
    raw,
    backing,
    target,
    context.destination,
  );
  // Snapshot the batch before the first await: edits made while this save is
  // in flight belong to the next save.
  const batch = backing.edits.slice();
  const fullBytes = await readSource(backing, "save");
  if (fullBytes === undefined) {
    throw saveRefused(
      "partial-load",
      "The file was opened in part, and the rest cannot be read. Open it with { partial: false }",
      target,
    );
  }
  return runSave(raw, () => {
    let rendered = fullBytes;
    const render = () => {
      rendered = renderReplay(
        batch,
        context.createHandle,
        fullBytes,
        context.options,
        target,
      );
      return bytesContent(rendered);
    };
    commitContent(target, render, saved);
    return settleAfterPublish(context, {
      windows: inPlace
        ? windowsOf(rendered, backing.maxHeaderSize, backing.maxFooterSize)
        : undefined,
      remaining: backing.edits.slice(batch.length),
      batchLength: batch.length,
      rendered,
    });
  });
}
