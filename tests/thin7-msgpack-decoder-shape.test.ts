/**
 * Thin-7: the BOM-preserving transport overrides a private @msgpack/msgpack
 * decoder method. If the dependency's decoder shape changes, decoding must
 * fail explicitly instead of silently restoring BOM stripping.
 */
import { describe, expect, it } from "vite-plus/test";
import { Decoder } from "@msgpack/msgpack";
import { decodeMessagePackBytes } from "../src/msgpack/transport-decoder.ts";
import { decodeMessagePack } from "../src/msgpack/decoder.ts";
import { MetadataError } from "../src/errors.ts";

describe("msgpack BOM decoder compatibility guard", () => {
  it("fails explicitly when the dependency decoder loses decodeString", () => {
    const proto = Decoder.prototype as unknown as Record<string, unknown>;
    const original = proto.decodeString;
    expect(typeof original).toStrictEqual("function");
    delete proto.decodeString;
    try {
      const encoded = new Uint8Array([0xa1, 0x61]);
      expect(() => decodeMessagePackBytes(encoded)).toThrow(/incompatible/i);
      expect(() => decodeMessagePack(encoded)).toThrow(MetadataError);
    } finally {
      proto.decodeString = original;
    }
  });
});
