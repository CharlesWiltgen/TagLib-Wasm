/**
 * @fileoverview BWF (`bext` + iXML) operations, factored out of AudioFileImpl
 * to keep that file under the size limit. Each function takes the raw FileHandle
 * plus the already-resolved format string (for the unsupported-format guard).
 */

import { unsupportedOperation } from "../errors/argument-error.ts";
import type { FileHandle } from "../wasm.ts";
import type { BroadcastAudioExtension } from "../types/bwf.ts";
import { decodeBext, encodeBext } from "../bwf/bext.ts";
import { isWriteBack } from "../utils/same-value.ts";
import { givenBytes } from "./byte-input.ts";
import { assertStorableString } from "./string-input.ts";

const BWF_FORMATS = new Set(["WAV", "FLAC"]);

function requireBwf(format: string): void {
  if (!BWF_FORMATS.has(format)) {
    throw unsupportedOperation("BWF metadata", format, ["WAV", "FLAC"]);
  }
}

export function getBextData(
  handle: FileHandle,
): Uint8Array<ArrayBuffer> | undefined {
  const raw = handle.getBextData();
  return raw && raw.length > 0 ? raw : undefined;
}

export function setBextData(
  handle: FileHandle,
  format: string,
  data: Uint8Array | null,
): void {
  requireBwf(format);
  const bytes = data === null ? null : givenBytes(data, "bext data");
  const unchanged = bytes?.length
    ? isWriteBack(bytes, () => getBextData(handle))
    : !handle.holds("bext");
  if (unchanged) return;
  handle.setBextData(bytes);
}

export function getBext(
  handle: FileHandle,
): BroadcastAudioExtension | undefined {
  const raw = handle.getBextData();
  return raw && raw.length > 0 ? decodeBext(raw) : undefined;
}

export function setBext(
  handle: FileHandle,
  format: string,
  bext: BroadcastAudioExtension,
): void {
  requireBwf(format);
  const textual: ReadonlyArray<readonly [string, string | undefined]> = [
    ["bext description", bext.description],
    ["bext originator", bext.originator],
    ["bext originator reference", bext.originatorReference],
    ["bext origination date", bext.originationDate],
    ["bext origination time", bext.originationTime],
    ["bext coding history", bext.codingHistory],
    ["bext UMID", bext.umid],
  ];
  for (const [label, value] of textual) {
    if (typeof value === "string") assertStorableString(value, label);
  }
  handle.setBextData(encodeBext(bext));
}

export function getIxml(handle: FileHandle): string | undefined {
  return handle.getIxml();
}

export function setIxml(
  handle: FileHandle,
  format: string,
  data: string | null,
): void {
  requireBwf(format);
  if (data !== null) assertStorableString(data, "iXML data");
  const unchanged = data
    ? isWriteBack(data, () => getIxml(handle))
    : !handle.holds("ixml");
  if (unchanged) return;
  handle.setIxml(data);
}
