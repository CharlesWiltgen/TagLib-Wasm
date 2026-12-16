/**
 * The path open for the WASI backend: `WasiFileHandle.loadFromPath` plus host
 * reachability, empty-file diagnostics, and descriptor-generation binding.
 *
 * The shared native selector (`src/capi/taglib_select.cpp`, called by
 * `LiveFile::openPath`) is the sole admission authority for both path and
 * buffer opens: it weighs content evidence and the filename (owner decision
 * D1, taglib_select.h). Host-side code only reports what the guest cannot: a path
 * outside every preopen, a zero-byte file, and the identity of the descriptor
 * the host actually opened for the guest.
 */

import type {
  AudioPathOpenResult,
  FileHandle,
  WasmFileHandle,
} from "../../wasm.ts";
import type { OpenedFileIdentity } from "../wasi-fs-provider.ts";
import type { WasiModule } from "./types.ts";
import {
  FileOperationError,
  InvalidFormatError,
} from "../../errors/classes.ts";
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
    throw new FileOperationError(
      "read",
      "The path is outside the WASI preopens this host was created with",
      displayPath,
    );
  }
  if ((await getFileSize(hostPath)) === 0) {
    throw new InvalidFormatError(`The file is empty. Path: ${displayPath}`);
  }

  wasi.resetOpenedFileTrace();
  const handle = backend.createFileHandle() as WasmFileHandle;
  try {
    const loaded = handle.loadFromPath!(wasiPath);
    if (!loaded) {
      throw new InvalidFormatError(
        `Failed to load audio file. Path: ${displayPath}`,
      );
    }
    const opened = wasi.takeOpenedFileIdentities();
    const descriptorIdentity = verifyOpenedIdentity(
      displayPath,
      hostPath,
      opened,
      expectedIdentity,
    );
    return {
      handle,
      ...(descriptorIdentity !== undefined
        ? { identity: descriptorIdentity }
        : {}),
    };
  } catch (error) {
    handle.destroy();
    throw error;
  } finally {
    wasi.resetOpenedFileTrace();
  }
}

function verifyOpenedIdentity(
  displayPath: string,
  hostPath: string,
  opened: readonly OpenedFileIdentity[],
  expectedIdentity: FileIdentity | undefined,
): FileIdentity | undefined {
  const matched = opened.filter((entry) => entry.path === hostPath);
  const entries = matched.length > 0 ? matched : opened;
  if (expectedIdentity === undefined) {
    if (entries.length !== 1) return undefined;
    const entry = entries[0];
    if (
      entry.identity !== undefined &&
      entry.afterIdentity !== undefined &&
      !sameFileVersion(entry.identity, entry.afterIdentity)
    ) {
      throw new FileOperationError(
        "read",
        `${displayPath} changed while it was being read`,
        displayPath,
      );
    }
    return entry.afterIdentity ?? entry.identity;
  }
  const matches = entries.every(
    (entry) =>
      entry.identity !== undefined &&
      entry.afterIdentity !== undefined &&
      sameFileVersion(expectedIdentity, entry.identity) &&
      sameFileVersion(expectedIdentity, entry.afterIdentity),
  );
  if (entries.length === 0 || !matches) {
    throw new FileOperationError(
      "read",
      `${displayPath} changed while it was being read`,
      displayPath,
    );
  }
  return entries[0].afterIdentity ?? expectedIdentity;
}
