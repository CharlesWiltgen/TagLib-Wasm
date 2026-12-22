/**
 * Pure disc-folder grammar and album grouping — no Wasm, no runtime deps.
 *
 * @module disc-folder
 *
 * Import from this subpath when all you need is `discFolderInfo` (or the pure
 * `groupAlbums` core): unlike the main entry or `./folder`, this module's
 * graph contains no Wasm loader, so it works in browsers and UI contexts
 * without ever loading TagLib. CI guards the property (taglib-cd7b) — if a
 * future change pulls a non-pure import into this graph, the build fails.
 *
 * ```typescript
 * import { discFolderInfo } from "taglib-wasm/disc-folder";
 * discFolderInfo("CD1"); // { kind: "exact", number: 1, ... }
 * ```
 */
// taglib-ys7m: the grouping surface now spans four modules; export the public
// names explicitly so internal helpers (DiscParse, OkItem, ...) stay private.
export { discFolderInfo } from "./folder-api/folder-disc.ts";
export { groupAlbums } from "./folder-api/album-grouping.ts";
export type {
  AlbumDisc,
  AlbumGroup,
  AlbumGroupingResult,
  AlbumGroupItem,
  AlbumGroupKey,
  DiscConfidence,
  DiscFolderInfo,
  GroupAlbumsOptions,
} from "./folder-api/album-types.ts";
export type { FolderScanResult } from "./folder-api/types.ts";
export { isTagLibError } from "./errors.ts";
export type { TagLibErrorCategory, TagLibErrorCode } from "./errors.ts";
