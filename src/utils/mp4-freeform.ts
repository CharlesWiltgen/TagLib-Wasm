/**
 * @fileoverview MP4 freeform value codec (taglib-gja).
 *
 * The FileHandle boundary carries one raw entry per data value: mean, name,
 * numeric AtomDataType, and raw bytes. The public API converts `utf8` to a
 * string, `integer` to a number, and leaves every other type as bytes.
 */

import { invalidArgument } from "../errors/argument-error.ts";
import type {
  MP4FreeformItem,
  MP4FreeformType,
  RawMP4FreeformItem,
} from "../types/tags.ts";
import {
  assertStorableString,
  assertWellFormedString,
} from "../taglib/string-input.ts";
import { UTF8_DECODER } from "./utf8.ts";

type KnownFreeformType = Exclude<MP4FreeformType, "other">;

/** AtomDataType codes from lib/taglib/taglib/mp4/mp4atom.h. */
const TYPE_TO_CODE: Readonly<Record<KnownFreeformType, number>> = {
  implicit: 0,
  utf8: 1,
  utf16: 2,
  jpeg: 13,
  png: 14,
  integer: 21,
  bmp: 27,
  undefined: 255,
};

const CODE_TO_TYPE: Readonly<Record<number, MP4FreeformType>> = {
  0: "implicit",
  1: "utf8",
  2: "utf16",
  13: "jpeg",
  14: "png",
  21: "integer",
  27: "bmp",
  255: "undefined",
};

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

/** Explicit per-value byte limit shared by the item and freeform surfaces. */
export const MP4_ITEM_VALUE_LIMIT = 1_048_576;

export function freeformTypeFromCode(code: number): MP4FreeformType {
  return CODE_TO_TYPE[code] ?? "other";
}

function freeformCode(type: MP4FreeformType, typeCode?: number): number {
  if (type === "other") {
    if (
      typeCode === undefined ||
      !Number.isInteger(typeCode) ||
      typeCode < 0 ||
      typeCode > 255
    ) {
      throw invalidArgument(
        "typeCode",
        'MP4 freeform type "other" requires typeCode 0..255',
        { operation: "write" },
      );
    }
    return typeCode;
  }
  return TYPE_TO_CODE[type];
}

function atomPartProblem(value: string): string | undefined {
  if (value.length === 0) return "must not be empty";
  if (value.includes(":")) return 'must not contain ":"';
  if (value.includes("\0")) return "must not contain embedded NUL bytes";
  return undefined;
}

function validateAtomPart(label: string, value: string): void {
  const problem = atomPartProblem(value);
  if (problem !== undefined) {
    throw invalidArgument(label, `MP4 freeform ${label} ${problem}`, {
      operation: "write",
    });
  }
}

/**
 * Parse a full `----:mean:name` key with the typed freeform-list grammar:
 * both parts non-empty and neither containing `:`. Returns undefined when the
 * shape is invalid. TagLib writes a name with a `:`, but this API has no form for it yet.
 */
export function parseFreeformAtomKey(
  key: string,
): { mean: string; name: string } | undefined {
  if (!key.startsWith("----:")) return undefined;
  const separator = key.indexOf(":", 5);
  if (separator === -1) return undefined;
  const mean = key.slice(5, separator);
  const name = key.slice(separator + 1);
  if (
    atomPartProblem(mean) !== undefined ||
    atomPartProblem(name) !== undefined
  ) {
    return undefined;
  }
  return { mean, name };
}

function encodeFreeformValue(
  type: MP4FreeformType,
  value: MP4FreeformItem["value"],
): Uint8Array {
  if (type === "utf8") {
    if (typeof value !== "string") {
      throw invalidArgument(
        "value",
        'MP4 freeform type "utf8" requires a string value',
        { operation: "write" },
      );
    }
    assertWellFormedString(value, "MP4 freeform utf8 value");
    return new TextEncoder().encode(value);
  }
  if (type === "integer") {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < INT32_MIN ||
      value > INT32_MAX
    ) {
      throw invalidArgument(
        "value",
        'MP4 freeform type "integer" requires an int32 value',
        { operation: "write" },
      );
    }
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setInt32(0, value, false);
    return bytes;
  }
  if (!(value instanceof Uint8Array)) {
    throw invalidArgument(
      "value",
      `MP4 freeform type "${type}" requires a Uint8Array value`,
      { operation: "write" },
    );
  }
  return new Uint8Array(value);
}

/** `bytes` as text; TagLib reads a malformed sequence back as "". */
function decodeUtf8Strictly(bytes: Uint8Array): string {
  const text = UTF8_DECODER.decode(bytes);
  const encoded = new TextEncoder().encode(text);
  if (
    encoded.length !== bytes.length ||
    encoded.some((byte, index) => byte !== bytes[index])
  ) {
    throw invalidArgument(
      "value",
      "Invalid MP4 freeform utf8 value: the bytes are not well-formed UTF-8",
      { operation: "write" },
    );
  }
  return text;
}

function decodeFreeformValue(
  type: MP4FreeformType,
  bytes: Uint8Array,
): MP4FreeformItem<Uint8Array<ArrayBuffer>>["value"] {
  if (type === "utf8") return UTF8_DECODER.decode(bytes);
  if (type === "integer" && bytes.byteLength === 4) {
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, false);
  }
  return new Uint8Array(bytes);
}

/**
 * Reject a list that gives one `mean`/`name` atom values of different types.
 * TagLib stores one AtomDataType per item, so a mixed list would silently drop
 * all but the first group when the setter groups equal types (taglib-gja review).
 */
export function validateFreeformItems(items: readonly MP4FreeformItem[]): void {
  const types = new Map<string, number>();
  for (const item of items) {
    validateAtomPart("mean", item.mean);
    validateAtomPart("name", item.name);
    assertStorableString(item.mean, "MP4 freeform mean");
    assertStorableString(item.name, "MP4 freeform name");
    if (item.type === "utf8") {
      if (typeof item.value !== "string") {
        throw invalidArgument(
          "value",
          'MP4 freeform type "utf8" requires a string value',
          { operation: "write" },
        );
      }
      assertStorableString(item.value, "MP4 freeform utf8 value");
    }
    const atom = `${item.mean}\u0000${item.name}`;
    const type = freeformCode(item.type, item.typeCode);
    const previous = types.get(atom);
    if (previous !== undefined && previous !== type) {
      throw invalidArgument(
        "items",
        `MP4 freeform atom "${item.mean}:${item.name}" cannot mix AtomDataType codes ${previous} and ${type}`,
        { operation: "write" },
      );
    }
    types.set(atom, type);
  }
}

/** Public item -> raw FileHandle entry. */
export function toRawFreeformItem(item: MP4FreeformItem): RawMP4FreeformItem {
  validateAtomPart("mean", item.mean);
  validateAtomPart("name", item.name);
  assertStorableString(item.mean, "MP4 freeform mean");
  assertStorableString(item.name, "MP4 freeform name");
  const type = freeformCode(item.type, item.typeCode);
  const value = encodeFreeformValue(item.type, item.value);
  // TagLib reads this atom type as text whether the caller said "utf8" or
  // gave the bytes under "other" with typeCode 1.
  if (type === TYPE_TO_CODE.utf8) {
    assertStorableString(decodeUtf8Strictly(value), "MP4 freeform utf8 value");
  }
  return { mean: item.mean, name: item.name, type, value };
}

/** Raw FileHandle entry -> public item. */
export function fromRawFreeformItem(
  raw: RawMP4FreeformItem,
): MP4FreeformItem<Uint8Array<ArrayBuffer>> {
  const type = freeformTypeFromCode(raw.type);
  if (type === "integer" && raw.value.byteLength !== 4) {
    // AtomDataType 21 legally carries 1/2/3/8-byte payloads, but the public
    // "integer" shape is int32-only. Report the raw bytes as "other" so a
    // getter's output is a value the setter can write back.
    return {
      mean: raw.mean,
      name: raw.name,
      type: "other",
      typeCode: raw.type,
      value: new Uint8Array(raw.value),
    };
  }
  const value = decodeFreeformValue(type, raw.value);
  return type === "other"
    ? { mean: raw.mean, name: raw.name, type, typeCode: raw.type, value }
    : { mean: raw.mean, name: raw.name, type, value };
}
