/**
 * Typed PropertyMap bridge (taglib-saq6 split).
 *
 * Reads live in `tag-mapping-read.ts`, writes in `tag-mapping-write.ts`; this
 * module keeps the public path stable for importers.
 */

export * from "./tag-mapping-read.ts";
export * from "./tag-mapping-write.ts";
