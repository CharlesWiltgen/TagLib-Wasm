/** MessagePack decoder — converts binary MessagePack from the C API to JS objects. */

import { BASIC_PROPERTIES } from "../constants/basic-properties.ts";
import type { DecoderOptions } from "@msgpack/msgpack";
import { decodeMessagePackBytes as decode } from "./transport-decoder.ts";
import { errorMessage, MetadataError } from "../errors/classes.ts";
import type {
  AudioProperties,
  ExtendedTag,
  Picture,
  PropertyMap,
} from "../types.ts";
import type { MessagePackDataType, RawTagData } from "./types.ts";
import { remapKeysFromTagLib } from "../constants/properties.ts";

/**
 * Derive decoder limits from the payload itself. Every array element, map
 * entry, string, binary or extension consumes at least one byte of the encoded
 * buffer, so a valid MessagePack value cannot declare more entries/bytes than
 * the buffer holds. This replaces arbitrary fixed caps (which rejected valid
 * high-cardinality properties) while still rejecting a malformed header that
 * claims more than the available bytes can supply.
 */
function decodeOptionsFor(buffer: Uint8Array): DecoderOptions {
  const limit = Math.max(1, buffer.length);
  return {
    useBigInt64: false,
    maxStrLength: limit,
    maxBinLength: limit,
    maxArrayLength: limit,
    maxMapLength: limit,
    maxExtLength: limit,
  };
}

export function decodeTagData(msgpackBuffer: Uint8Array): RawTagData {
  try {
    const raw = decode(
      msgpackBuffer,
      decodeOptionsFor(msgpackBuffer),
    ) as Record<string, unknown>;
    return remapKeysFromTagLib(raw);
  } catch (error) {
    throw new MetadataError(
      "read",
      `Failed to decode tag data: ${errorMessage(error)}`,
    );
  }
}

export function decodeAudioProperties(
  msgpackBuffer: Uint8Array,
): AudioProperties {
  try {
    const raw = decode(
      msgpackBuffer,
      decodeOptionsFor(msgpackBuffer),
    ) as Record<string, unknown>;
    if ("length" in raw && !("duration" in raw)) {
      raw.duration = raw.length;
      delete raw.length;
    }
    return raw as unknown as AudioProperties;
  } catch (error) {
    throw new MetadataError(
      "read",
      `Failed to decode audio properties: ${errorMessage(error)}`,
    );
  }
}

export function decodePropertyMap(msgpackBuffer: Uint8Array): PropertyMap {
  try {
    return decode(
      msgpackBuffer,
      decodeOptionsFor(msgpackBuffer),
    ) as PropertyMap;
  } catch (error) {
    throw new MetadataError(
      "read",
      `Failed to decode property map: ${errorMessage(error)}`,
    );
  }
}

export function decodePicture(msgpackBuffer: Uint8Array): Picture {
  try {
    const picture = decode(
      msgpackBuffer,
      decodeOptionsFor(msgpackBuffer),
    ) as Record<string, unknown>;
    coercePictureData(picture);
    return picture as unknown as Picture;
  } catch (error) {
    throw new MetadataError(
      "read",
      `Failed to decode picture data: ${errorMessage(error)}`,
    );
  }
}

export function decodePictureArray(msgpackBuffer: Uint8Array): Picture[] {
  try {
    const pictures = decode(
      msgpackBuffer,
      decodeOptionsFor(msgpackBuffer),
    ) as unknown[];
    return pictures.map((picture) => {
      const record = picture as Record<string, unknown>;
      coercePictureData(record);
      return record as unknown as Picture;
    });
  } catch (error) {
    throw new MetadataError(
      "read",
      `Failed to decode picture array: ${errorMessage(error)}`,
    );
  }
}

export function decodeMessagePack<T = unknown>(
  msgpackBuffer: Uint8Array,
  options: Partial<DecoderOptions> = {},
): T {
  try {
    const mergedOptions = {
      ...decodeOptionsFor(msgpackBuffer),
      ...options,
    };
    return decode(msgpackBuffer, mergedOptions) as T;
  } catch (error) {
    throw new MetadataError(
      "read",
      `Failed to decode data: ${errorMessage(error)}`,
    );
  }
}

function isAudioProperties(obj: Record<string, unknown>): boolean {
  return (
    "bitrate" in obj &&
    "sampleRate" in obj &&
    ("length" in obj || "duration" in obj)
  );
}

function isPicture(obj: Record<string, unknown>): boolean {
  return "mimeType" in obj && "data" in obj;
}

function coercePictureData(obj: Record<string, unknown>): void {
  if (obj.data && !(obj.data instanceof Uint8Array)) {
    obj.data = new Uint8Array(obj.data as ArrayLike<number>);
  }
}

/** The basic fields whose presence, by name or wire key, marks tag data. */
const TAG_SIGNAL_FIELDS = [
  "title",
  "artist",
  "album",
] as const satisfies ReadonlyArray<keyof typeof BASIC_PROPERTIES>;

function isTagLike(obj: Record<string, unknown>): boolean {
  return TAG_SIGNAL_FIELDS.some(
    (field) => field in obj || BASIC_PROPERTIES[field].key in obj,
  );
}

function isPropertyMap(obj: Record<string, unknown>): boolean {
  const values = Object.values(obj);
  return values.length > 0 && values.every((value) => Array.isArray(value));
}

export function decodeMessagePackAuto(
  msgpackBuffer: Uint8Array,
): ExtendedTag | AudioProperties | Picture | PropertyMap {
  try {
    const decoded = decode(msgpackBuffer, decodeOptionsFor(msgpackBuffer));
    if (decoded && typeof decoded === "object") {
      const obj = decoded as Record<string, unknown>;
      if (isAudioProperties(obj)) {
        if ("length" in obj && !("duration" in obj)) {
          obj.duration = obj.length;
          delete obj.length;
        }
        return obj;
      }
      if (isPicture(obj)) {
        coercePictureData(obj);
        return obj;
      }
      // PropertyMap before TagLike: UPPERCASE-keyed PropertyMaps (e.g. {TITLE: ["Song"]})
      // would match isTagLike's UPPERCASE check and get incorrectly normalized.
      if (isPropertyMap(obj)) return obj;
      if (isTagLike(obj)) {
        return remapKeysFromTagLib(obj);
      }
    }
    throw new MetadataError(
      "read",
      `Unexpected non-object MessagePack data: ${typeof decoded}`,
    );
  } catch (error) {
    throw new MetadataError(
      "read",
      `Failed to decode data with auto-detection: ${errorMessage(error)}`,
    );
  }
}

export function isValidMessagePack(buffer: Uint8Array): boolean {
  try {
    decode(buffer, decodeOptionsFor(buffer));
    return true;
  } catch {
    return false;
  }
}

function detectType(decoded: unknown): MessagePackDataType {
  if (Array.isArray(decoded)) return "array";
  if (decoded instanceof Uint8Array) return "binary";
  if (typeof decoded === "object" && decoded !== null) return "map";
  if (typeof decoded === "string") return "string";
  if (typeof decoded === "number") return "number";
  if (typeof decoded === "boolean") return "boolean";
  if (decoded === null) return "null";
  return "unknown";
}

export function getMessagePackInfo(buffer: Uint8Array): {
  isValid: boolean;
  approximateSize: number;
  type: MessagePackDataType;
} {
  const info = {
    isValid: false,
    approximateSize: buffer.length,
    type: "unknown" as MessagePackDataType,
  };
  if (buffer.length === 0) return info;

  try {
    const decoded = decode(buffer, decodeOptionsFor(buffer));
    info.isValid = true;
    info.type = detectType(decoded);
  } catch {
    // Keep isValid as false
  }
  return info;
}

export function decodeFastTagData(
  msgpackBuffer: Uint8Array,
): Pick<ExtendedTag, "title" | "artist" | "album" | "year" | "track"> {
  try {
    const decoded = decode(
      msgpackBuffer,
      decodeOptionsFor(msgpackBuffer),
    ) as ExtendedTag;
    return {
      ...(decoded.title !== undefined ? { title: decoded.title } : {}),
      ...(decoded.artist !== undefined ? { artist: decoded.artist } : {}),
      ...(decoded.album !== undefined ? { album: decoded.album } : {}),
      ...(decoded.year !== undefined ? { year: decoded.year } : {}),
      ...(decoded.track !== undefined ? { track: decoded.track } : {}),
    };
  } catch (error) {
    throw new MetadataError(
      "read",
      `Failed to decode fast tag data: ${errorMessage(error)}`,
    );
  }
}
