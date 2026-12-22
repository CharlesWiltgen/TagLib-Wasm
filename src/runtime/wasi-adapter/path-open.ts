/**
 * The path open for the WASI backend: `WasiFileHandle.loadFromPath` plus host
 * reachability, empty-file diagnostics, and descriptor-generation binding.
 *
 * The shared native selector (`src/capi/taglib_select.cpp`, called by
 * `LiveFile::openPath`) is the sole admission authority for both path and
 * buffer opens: it weighs content evidence and the filename (owner decision
 * D1, taglib_select.h). Host-side code only reports what the guest cannot: a path
 * outside every preopen, an error of the system, and the identity of the descriptor
 * the host actually opened for the guest.
 */

import type {
  AudioPathOpenResult,
  FileHandle,
  WasmFileHandle,
} from "../../wasm.ts";
import type { OpenedFileIdentity } from "../wasi-fs-provider.ts";
import type { WasiModule } from "./types.ts";
import { taglibError } from "../../errors/base.ts";
import { changedWhileRead } from "../../errors/file-error.ts";
import { getFileSize } from "../../utils/file.ts";
import {
  sameFileVersion,
  type FileIdentity,
} from "../../utils/file-identity.ts";

/** The WASI backend this open runs on: its host module and handle factory. */
export interface PathOpenHost {
  readonly hostModule: WasiModule;
  createFileHandle(): FileHandle;
}

/**
 * Load an audio file by path through the shared native selector.
 *
 * `expectedIdentity` is the generation captured by the caller before the open.
 * The descriptor identity captured by the host when the guest opened the file
 * must match it; otherwise the handle is destroyed and the open rejected
 * before the handle is exposed.
 */
export async function openAudioPath(
  backend: PathOpenHost,
  wasiPath: string,
  displayPath: string,
  expectedIdentity?: FileIdentity,
): Promise<AudioPathOpenResult> {
  const wasi = backend.hostModule;
  const hostPath = wasi.hostPathFor(wasiPath);
  if (hostPath === undefined) {
    throw taglibError(
      "PATH_OUTSIDE_SANDBOX",
      "No folder given to the backend holds it",
      {},
      { operation: "open", path: displayPath },
    );
  }
  const size = await getFileSize(hostPath);

  wasi.resetOpenedFileTrace();
  const handle = backend.createFileHandle() as WasmFileHandle;
  try {
    handle.loadFromPath!(wasiPath, size);
    return {
      handle,
      ...verifiedSource(
        displayPath,
        hostPath,
        wasi.takeOpenedFileIdentities(),
        expectedIdentity,
      ),
    };
  } catch (error) {
    handle.destroy();
    throw error;
  } finally {
    wasi.resetOpenedFileTrace();
  }
}

/** The descriptor that the handle reads from, and the generation that it was loaded in. */
function verifiedSource(
  displayPath: string,
  hostPath: string,
  opened: readonly OpenedFileIdentity[],
  expectedIdentity: FileIdentity | undefined,
): Omit<AudioPathOpenResult, "handle"> {
  const matched = opened.filter((entry) => entry.path === hostPath);
  const entries = matched.length > 0 ? matched : opened;
  const source = entries.at(-1);
  if (source === undefined) throw changedWhileRead(displayPath);
  const { currentIdentity } = source;
  const identity = expectedIdentity ?? source.identity;
  if (identity === undefined) return { currentIdentity };
  const isUnchanged = entries.every(
    (entry) =>
      sameFileVersion(identity, entry.identity) &&
      sameFileVersion(identity, entry.currentIdentity()),
  );
  if (!isUnchanged) throw changedWhileRead(displayPath);
  return { identity: currentIdentity() ?? identity, currentIdentity };
}
