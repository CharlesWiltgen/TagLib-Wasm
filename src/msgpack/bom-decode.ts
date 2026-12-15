/**
 * MessagePack decoder with a BOM-preserving UTF-8 text transport.
 *
 * `@msgpack/msgpack` switches to a shared default `TextDecoder` above 200
 * bytes, which strips a leading U+FEFF. Every string value this boundary
 * decodes must preserve it, so decode locally with the shared decoder while
 * keeping the package's option surface (limits, extensions, bigint, rawStrings).
 */

import { DecodeError, type DecoderOptions } from "@msgpack/msgpack";
import { UTF8_DECODER } from "../utils/utf8.ts";
import {
  ByteReader,
  type ResolvedOptions,
  resolveOptions,
} from "./bom-reader.ts";

const MAX_DEPTH = 512;

class BomDecoder {
  private readonly reader: ByteReader;
  private readonly options: ResolvedOptions;
  private depth = 0;

  constructor(bytes: Uint8Array, options: ResolvedOptions) {
    this.reader = new ByteReader(bytes);
    this.options = options;
  }

  decode(): unknown {
    const value = this.readValue(false);
    if (this.reader.remaining !== 0) {
      throw new DecodeError(
        `Extra ${this.reader.remaining} byte(s) found in buffer`,
      );
    }
    return value;
  }

  private readValue(isMapKey: boolean): unknown {
    if (this.depth > MAX_DEPTH) {
      throw new DecodeError("Maximum nesting depth exceeded");
    }
    const head = this.reader.u8();
    if (head <= 0x7f) return head;
    if (head >= 0xe0) return head - 0x100;
    if (head <= 0x8f) return this.readMap(head & 0x0f);
    if (head <= 0x9f) return this.readArray(head & 0x0f);
    if (head <= 0xbf) return this.readString(head - 0xa0, isMapKey);
    return this.readTag(head, isMapKey);
  }

  private readTag(head: number, isMapKey: boolean): unknown {
    if (head === 0xc0) return null;
    if (head === 0xc2) return false;
    if (head === 0xc3) return true;
    if (head === 0xca) return this.reader.f32();
    if (head === 0xcb) return this.reader.f64();
    if (head >= 0xcc && head <= 0xcf) return this.readUnsigned(head);
    if (head >= 0xd0 && head <= 0xd3) return this.readSigned(head);
    return this.readCompoundOrString(head, isMapKey);
  }

  private readSized(offset: number): number {
    if (offset === 0) return this.reader.u8();
    if (offset === 1) return this.reader.u16();
    return this.reader.u32();
  }

  private readUnsigned(head: number): number | bigint {
    if (head === 0xcc) return this.reader.u8();
    if (head === 0xcd) return this.reader.u16();
    if (head === 0xce) return this.reader.u32();
    return this.reader.u64(this.options.useBigInt64);
  }

  private readSigned(head: number): number | bigint {
    if (head === 0xd0) return this.reader.i8();
    if (head === 0xd1) return this.reader.i16();
    if (head === 0xd2) return this.reader.i32();
    return this.reader.i64(this.options.useBigInt64);
  }

  private readCompoundOrString(head: number, isMapKey: boolean): unknown {
    if (head >= 0xc4 && head <= 0xc6) {
      return this.readBinary(this.readSized(head - 0xc4));
    }
    if (head >= 0xc7 && head <= 0xc9) {
      return this.readExtension(this.readSized(head - 0xc7));
    }
    if (head >= 0xd4 && head <= 0xd8) {
      return this.readExtension(1 << (head - 0xd4));
    }
    if (head >= 0xd9 && head <= 0xdb) {
      return this.readString(this.readSized(head - 0xd9), isMapKey);
    }
    if (head === 0xdc) return this.readArray(this.reader.u16());
    if (head === 0xdd) return this.readArray(this.reader.u32());
    if (head === 0xde) return this.readMap(this.reader.u16());
    if (head === 0xdf) return this.readMap(this.reader.u32());
    throw new DecodeError(`Unrecognized type byte: 0x${head.toString(16)}`);
  }

  private readString(length: number, isMapKey: boolean): string | Uint8Array {
    const raw = !isMapKey && this.options.rawStrings;
    const limit = raw ? this.options.maxBinLength : this.options.maxStrLength;
    if (length > limit) {
      throw new DecodeError(`Max length exceeded: string length ${length}`);
    }
    const bytes = this.reader.take(length);
    return raw ? bytes : UTF8_DECODER.decode(bytes);
  }

  private readBinary(length: number): Uint8Array {
    if (length > this.options.maxBinLength) {
      throw new DecodeError(`Max length exceeded: binary length ${length}`);
    }
    return this.reader.take(length);
  }

  private readExtension(length: number): unknown {
    if (length > this.options.maxExtLength) {
      throw new DecodeError(`Max length exceeded: extension length ${length}`);
    }
    const extType = this.reader.i8();
    const data = this.reader.take(length);
    return this.options.extensionCodec.decode(data, extType, undefined);
  }

  private readArray(size: number): unknown[] {
    if (size > this.options.maxArrayLength) {
      throw new DecodeError(`Max length exceeded: array length ${size}`);
    }
    if (size > this.reader.remaining) {
      throw new RangeError("Insufficient data");
    }
    const array: unknown[] = [];
    this.depth++;
    try {
      for (let i = 0; i < size; i++) array.push(this.readValue(false));
    } finally {
      this.depth--;
    }
    return array;
  }

  private readMap(size: number): Record<string, unknown> {
    if (size > this.options.maxMapLength) {
      throw new DecodeError(`Max length exceeded: map length ${size}`);
    }
    if (size * 2 > this.reader.remaining) {
      throw new RangeError("Insufficient data");
    }
    const map: Record<string, unknown> = {};
    this.depth++;
    try {
      for (let i = 0; i < size; i++) {
        const rawKey = this.readValue(true);
        if (rawKey === "__proto__") {
          throw new DecodeError("The key __proto__ is not allowed");
        }
        const key = this.options.mapKeyConverter(rawKey);
        const value = this.readValue(false);
        Object.defineProperty(map, String(key), {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    } finally {
      this.depth--;
    }
    return map;
  }
}

function toBytes(
  buffer: ArrayLike<number> | ArrayBufferView | ArrayBufferLike,
): Uint8Array {
  if (buffer instanceof Uint8Array) return buffer;
  if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  if (
    typeof SharedArrayBuffer !== "undefined" &&
    buffer instanceof SharedArrayBuffer
  ) {
    return new Uint8Array(buffer);
  }
  return new Uint8Array(buffer as ArrayLike<number>);
}

export function decodeMessagePackBytes(
  buffer: ArrayLike<number> | ArrayBufferView | ArrayBufferLike,
  options: Partial<DecoderOptions> = {},
): unknown {
  return new BomDecoder(toBytes(buffer), resolveOptions(options)).decode();
}
