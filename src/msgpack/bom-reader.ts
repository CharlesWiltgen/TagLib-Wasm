import {
  DecodeError,
  ExtensionCodec,
  type DecoderOptions,
  type ExtensionCodecType,
} from "@msgpack/msgpack";

const DEFAULT_MAX = 0xffff_ffff;

export type MapKeyType = string | number;

export type ResolvedOptions = {
  useBigInt64: boolean;
  rawStrings: boolean;
  maxStrLength: number;
  maxBinLength: number;
  maxArrayLength: number;
  maxMapLength: number;
  maxExtLength: number;
  mapKeyConverter: (key: unknown) => MapKeyType;
  extensionCodec: ExtensionCodecType<undefined>;
};

function defaultMapKeyConverter(key: unknown): MapKeyType {
  if (typeof key === "string" || typeof key === "number") return key;
  throw new DecodeError(
    `The type of key must be string or number but ${typeof key}`,
  );
}

export function resolveOptions(
  options: Partial<DecoderOptions> = {},
): ResolvedOptions {
  return {
    useBigInt64: options.useBigInt64 ?? false,
    rawStrings: options.rawStrings ?? false,
    maxStrLength: options.maxStrLength ?? DEFAULT_MAX,
    maxBinLength: options.maxBinLength ?? DEFAULT_MAX,
    maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX,
    maxMapLength: options.maxMapLength ?? DEFAULT_MAX,
    maxExtLength: options.maxExtLength ?? DEFAULT_MAX,
    mapKeyConverter: options.mapKeyConverter ?? defaultMapKeyConverter,
    extensionCodec: options.extensionCodec ?? ExtensionCodec.defaultCodec,
  };
}

export class ByteReader {
  pos = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.pos;
  }

  private advance(size: number): number {
    if (size < 0 || this.pos + size > this.bytes.length) {
      throw new RangeError("Insufficient data");
    }
    const at = this.pos;
    this.pos += size;
    return at;
  }

  u8(): number {
    return this.bytes[this.advance(1)];
  }

  i8(): number {
    return this.view.getInt8(this.advance(1));
  }

  u16(): number {
    return this.view.getUint16(this.advance(2));
  }

  i16(): number {
    return this.view.getInt16(this.advance(2));
  }

  u32(): number {
    return this.view.getUint32(this.advance(4));
  }

  i32(): number {
    return this.view.getInt32(this.advance(4));
  }

  f32(): number {
    return this.view.getFloat32(this.advance(4));
  }

  f64(): number {
    return this.view.getFloat64(this.advance(8));
  }

  u64(asBigInt: boolean): number | bigint {
    const at = this.advance(8);
    if (asBigInt) return this.view.getBigUint64(at);
    return (
      this.view.getUint32(at) * 0x1_0000_0000 + this.view.getUint32(at + 4)
    );
  }

  i64(asBigInt: boolean): number | bigint {
    const at = this.advance(8);
    if (asBigInt) return this.view.getBigInt64(at);
    return this.view.getInt32(at) * 0x1_0000_0000 + this.view.getUint32(at + 4);
  }

  take(size: number): Uint8Array {
    const at = this.advance(size);
    return this.bytes.slice(at, at + size);
  }
}
