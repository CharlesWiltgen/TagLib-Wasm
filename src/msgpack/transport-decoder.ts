/**
 * @msgpack/msgpack decode with a BOM-preserving UTF-8 text boundary.
 *
 * The dependency's shared UTF-8 decoder uses a default TextDecoder
 * (ignoreBOM:false) above 200 bytes, which strips a leading U+FEFF. All msgpack
 * structure, limits, extensions, recursion and binary payloads stay in the
 * package; only the string decode step is pinned to the shared BOM-preserving
 * decoder. Binary values still follow the package's decodeBinary path.
 *
 * `@msgpack/msgpack` is pinned to 3.1.3 in package.json because this relies on
 * the decoder's internal method/field shape. That shape is checked explicitly
 * before the override: a compatible-looking update that changes it fails loudly
 * instead of silently restoring BOM stripping.
 */

import { DecodeError, Decoder, type DecoderOptions } from "@msgpack/msgpack";
import { UTF8_DECODER } from "../utils/utf8.ts";

interface DecoderStringInternals {
  bytes: Uint8Array;
  pos: number;
  rawStrings: boolean;
  maxStrLength: number;
  maxBinLength: number;
  stateIsMapKey(): boolean;
  decodeString(byteLength: number, headerOffset: number): string | Uint8Array;
}

function assertRemaining(
  internals: DecoderStringInternals,
  headerOffset: number,
  byteLength: number,
): void {
  if (internals.bytes.byteLength < internals.pos + headerOffset + byteLength) {
    throw new RangeError("Insufficient data");
  }
}

function decoderInternals(decoder: Decoder): DecoderStringInternals {
  const candidate = decoder as unknown as Record<string, unknown>;
  const compatible =
    typeof candidate.decodeString === "function" &&
    typeof candidate.stateIsMapKey === "function" &&
    typeof candidate.pos === "number" &&
    typeof candidate.maxStrLength === "number" &&
    typeof candidate.maxBinLength === "number" &&
    "bytes" in candidate &&
    "rawStrings" in candidate;
  if (!compatible) {
    throw new Error(
      "@msgpack/msgpack decoder shape is incompatible with the BOM-preserving transport (pinned to 3.1.3): expected decodeString, stateIsMapKey, bytes, pos, rawStrings, maxStrLength, maxBinLength",
    );
  }
  return decoder as unknown as DecoderStringInternals;
}

function createBomDecoder(options: Partial<DecoderOptions>): Decoder {
  const decoder = new Decoder(options);
  const internals = decoderInternals(decoder);
  const suppliedKeyDecoder = options.keyDecoder ?? null;

  internals.decodeString = function decodeString(
    this: DecoderStringInternals,
    byteLength: number,
    headerOffset: number,
  ): string | Uint8Array {
    if (!this.rawStrings || this.stateIsMapKey()) {
      if (byteLength > this.maxStrLength) {
        throw new DecodeError(
          `Max length exceeded: UTF-8 byte length (${byteLength}) > maxStrLength (${this.maxStrLength})`,
        );
      }
      assertRemaining(this, headerOffset, byteLength);
      const offset = this.pos + headerOffset;
      let value: string;
      if (this.stateIsMapKey() && suppliedKeyDecoder?.canBeCached(byteLength)) {
        value = suppliedKeyDecoder.decode(this.bytes, offset, byteLength);
      } else {
        value = UTF8_DECODER.decode(
          this.bytes.subarray(offset, offset + byteLength),
        );
      }
      this.pos += headerOffset + byteLength;
      return value;
    }
    if (byteLength > this.maxBinLength) {
      throw new DecodeError(
        `Max length exceeded: bin length (${byteLength}) > maxBinLength (${this.maxBinLength})`,
      );
    }
    assertRemaining(this, headerOffset, byteLength);
    const offset = this.pos + headerOffset;
    const value = this.bytes.subarray(offset, offset + byteLength);
    this.pos += headerOffset + byteLength;
    return value;
  };

  return decoder;
}

export function decodeMessagePackBytes(
  buffer: ArrayLike<number> | ArrayBufferView | ArrayBufferLike,
  options: Partial<DecoderOptions> = {},
): unknown {
  return createBomDecoder(options).decode(buffer);
}
