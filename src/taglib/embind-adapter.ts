/**
 * Emscripten transport for the shared structure handle.
 *
 * The native module now exposes the same computed-diff boundary as WASI:
 * `readShim()` returns the MessagePack snapshot (per-owner `_tags` included)
 * and `writeShim()` applies exactly the `_owners` diff. No native tag object
 * is kept in sync with the JS structure; the structure is the authority and
 * the module is only storage.
 */

import type { FileHandle, RawId3v2Frame, WasmFileHandle } from "../wasm.ts";
import { decodeMessagePack } from "../msgpack/decoder.ts";
import { encodeTagData } from "../msgpack/encoder.ts";
import {
  StructureFileHandle,
  type StructureTransport,
} from "./structure-handle.ts";
import {
  FileOperationError,
  InvalidFormatError,
  MetadataError,
} from "../errors.ts";

const TL_ERROR_INVALID_INPUT = -1;
const TL_ERROR_AMBIGUOUS_VALUE = -8;
const TL_ERROR_BINARY_COLLISION = -9;

/** The thin Embind surface: read the snapshot, apply the diff. */
export interface EmbindFileHandle {
  loadFromBuffer(data: Uint8Array): boolean;
  /** The MessagePack read snapshot (same shape as the WASI read). */
  readShim(): Uint8Array | null;
  /** Apply the tags MessagePack; returns a tl_error_code (0 = success). */
  writeShim(tags: Uint8Array): number;
  /** Raw ID3v2 frames (MessagePack), or null when the file has none. */
  readId3v2Frames(id: string): Uint8Array | null;
  getBuffer(): Uint8Array;
  getWriteProtocol(): number;
  isValid(): boolean;
  destroy(): void;
}

class EmbindTransport implements StructureTransport {
  private raw: EmbindFileHandle;
  private destroyed = false;

  constructor(raw: EmbindFileHandle) {
    this.raw = raw;
  }

  readSnapshot(): Record<string, unknown> {
    const bytes = this.raw.readShim();
    if (bytes === null) {
      // The bytes are not a readable audio file: the load boundary turns this
      // into InvalidFormatError, and a post-save swap reports the unreadable
      // committed output as a file operation failure.
      throw new FileOperationError("read", "Failed to read the tag snapshot");
    }
    return decodeMessagePack<Record<string, unknown>>(bytes);
  }

  savePayload(payload: Record<string, unknown>): boolean {
    const code = this.raw.writeShim(encodeTagData(payload));
    if (code === 0) return true;
    const message = describeError(code);
    if (code === TL_ERROR_AMBIGUOUS_VALUE) {
      throw new MetadataError("write", message, undefined, {
        code: "AMBIGUOUS_VALUE",
      });
    }
    if (code === TL_ERROR_BINARY_COLLISION) {
      throw new MetadataError("write", message, undefined, {
        code: "BINARY_COLLISION",
      });
    }
    if (code === TL_ERROR_INVALID_INPUT) {
      throw new MetadataError("write", message, undefined, {
        code: "INVALID_INPUT",
      });
    }
    return false;
  }

  getBuffer(): Uint8Array {
    return this.raw.getBuffer();
  }

  isPathMode(): boolean {
    return false;
  }

  readId3v2Frames(id: string): RawId3v2Frame[] {
    const bytes = this.raw.readId3v2Frames(id);
    return bytes === null ? [] : decodeMessagePack<RawId3v2Frame[]>(bytes);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.raw.destroy();
  }
}

function describeError(code: number): string {
  switch (code) {
    case TL_ERROR_AMBIGUOUS_VALUE:
      return "The save would have to guess between conflicting values (AMBIGUOUS_VALUE)";
    case TL_ERROR_BINARY_COLLISION:
      return "A write would overwrite a binary tag item (BINARY_COLLISION)";
    case TL_ERROR_INVALID_INPUT:
      return "The computed write diff was rejected by the tag writer (INVALID_INPUT)";
    default:
      return `The tag writer failed (native error ${code})`;
  }
}

class EmbindStructureHandle extends StructureFileHandle implements FileHandle {
  private readonly raw: EmbindFileHandle;

  constructor(raw: EmbindFileHandle) {
    super(new EmbindTransport(raw));
    this.raw = raw;
  }

  override loadFromBuffer(data: Uint8Array): boolean {
    if (!this.raw.loadFromBuffer(data)) return false;
    return super.loadFromBuffer(data);
  }
}

/** @internal Wrap the raw Embind handle as a library-owned FileHandle. */
export function wrapEmbindHandle(raw: EmbindFileHandle): WasmFileHandle {
  return new EmbindStructureHandle(raw) as unknown as WasmFileHandle;
}
