/**
 * @fileoverview Main export barrel for types module
 */

// Re-export TagLibModule from wasm.ts
export type { TagLibModule } from "../wasm.ts";

// Audio format types and properties
export * from "./audio-formats.ts";

// Tag interfaces and PropertyMap
export * from "./tags.ts";

// Picture types and bitrate control modes
export type * from "./open-list.ts";
export * from "./pictures.ts";

// Chapter / cue-marker types
export * from "./chapters.ts";

// Typed ID3v2 synchronized frames (SYLT / ETCO)
export * from "./synchronized.ts";

// BWF (Broadcast Wave) types — bext / iXML
export * from "./bwf.ts";

// Save-time tag controls
export type { Id3v1SaveMode, SaveOptions } from "./save-options.ts";

// Configuration types
export * from "./config.ts";

// Format-specific property key narrowing
export * from "./format-property-keys.ts";
