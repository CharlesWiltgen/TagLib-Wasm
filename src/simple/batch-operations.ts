/**
 * Batch operations barrel (taglib-hjkn split). The read and write halves live
 * in batch-read.ts and batch-write.ts; this module keeps the existing import
 * path stable for the simple API and tests.
 */

export * from "./batch-types.ts";
export * from "./batch-read.ts";
export * from "./batch-write.ts";
