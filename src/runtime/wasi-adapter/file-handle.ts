/**
 * WASI FileHandle: the shared structure handle over the WASI storage boundary.
 *
 * All metadata (per-owner values, structured channels, exact MP4 items) lives
 * in the shared StructureFileHandle; this class contributes only path/buffer
 * access to the Wasm module. A save therefore sends the computed diff, never
 * an intent record.
 */

import type { FileHandle } from "../../wasm.ts";
import type { WasiModule } from "./types.ts";
import { WasiExecutionError } from "./types.ts";
import { decodeMessagePack } from "../../msgpack/decoder.ts";
import {
  StructureFileHandle,
  type StructureTransport,
} from "../../taglib/structure-handle.ts";
import * as wasmIo from "./wasm-io.ts";

class WasiTransport implements StructureTransport {
  private wasi: WasiModule;
  private fileData: Uint8Array | null = null;
  private filePath: string | null = null;
  private destroyed = false;

  constructor(wasi: WasiModule) {
    this.wasi = wasi;
  }

  setBuffer(data: Uint8Array): void {
    this.fileData = data;
    this.filePath = null;
  }

  setPath(path: string): void {
    this.filePath = path;
  }

  readSnapshot(): Record<string, unknown> {
    if (this.destroyed) {
      throw new WasiExecutionError("FileHandle has been destroyed");
    }
    const bytes =
      this.filePath !== null
        ? wasmIo.readTagsFromWasmPath(this.wasi, this.filePath)
        : wasmIo.readTagsFromWasm(
            this.wasi,
            this.fileData ?? new Uint8Array(0),
          );
    return decodeMessagePack<Record<string, unknown>>(bytes);
  }

  savePayload(payload: Record<string, unknown>): boolean {
    if (this.filePath !== null) {
      return wasmIo.writeTagsToWasmPath(this.wasi, this.filePath, payload);
    }
    if (this.fileData === null) return false;
    const result = wasmIo.writeTagsToWasm(this.wasi, this.fileData, payload);
    if (!result) return false;
    this.fileData = result;
    return true;
  }

  getBuffer(): Uint8Array {
    return this.fileData ?? new Uint8Array(0);
  }

  isPathMode(): boolean {
    return this.filePath !== null;
  }

  readId3v2Frames(id: string): import("../../wasm.ts").RawId3v2Frame[] {
    if (this.filePath !== null) {
      return wasmIo.readId3v2FramesFromWasm(
        this.wasi,
        this.filePath,
        id === "" ? undefined : id,
      );
    }
    if (this.fileData === null) return [];
    return wasmIo.readId3v2FramesFromWasm(
      this.wasi,
      this.fileData,
      id === "" ? undefined : id,
    );
  }

  destroy(): void {
    this.destroyed = true;
    this.fileData = null;
    this.filePath = null;
  }
}

export class WasiFileHandle extends StructureFileHandle implements FileHandle {
  private readonly wasiTransport: WasiTransport;

  constructor(wasiModule: WasiModule) {
    const transport = new WasiTransport(wasiModule);
    super(transport);
    this.wasiTransport = transport;
  }

  override loadFromBuffer(data: Uint8Array): boolean {
    this.wasiTransport.setBuffer(data);
    return super.loadFromBuffer(data);
  }

  override loadFromPath(path: string): boolean {
    this.wasiTransport.setPath(path);
    return super.loadFromPath(path);
  }
}
