/**
 * Per-file disc evidence and folder identity (taglib-saq6 split).
 *
 * Resolves each file's disc number from its own directory, the nearest
 * confirmed disc ancestor, or a flat filename prefix, and derives the album
 * title a folder implies.
 */

import { basename } from "../utils/path.ts";
import { dirname } from "./folder-disc.ts";
import type {
  DiscConfidence,
  DiscParse,
  FileDiscEvidence,
  OkItem,
} from "./album-types.ts";

export type ConfirmedDiscs = Map<
  string,
  { parse: DiscParse; confidence: DiscConfidence }
>;

export type FolderIdentity = { title: string; titleSource: string };

/** Resolve the per-file disc evidence (own/ancestor parse, flat prefix). */
export function evidenceFor(
  item: OkItem,
  confirmedDiscs: ConfirmedDiscs,
  flatSubdivisions: Map<string, Map<string, number>>,
): FileDiscEvidence | undefined {
  const dir = dirname(item.path);
  // 1. Own directory parses as a confirmed disc folder.
  const own = confirmedDiscs.get(dir);
  if (own) {
    return {
      folderDiscNumber: own.parse.number,
      total: own.parse.total,
      folderDiscTitle: own.parse.discTitle,
      confidence: own.confidence,
      albumDir: dirname(dir),
    };
  }
  // 2. Nearest confirmed disc ancestor.
  let cursor = dirname(dir);
  while (cursor !== undefined) {
    const entry = confirmedDiscs.get(cursor);
    if (entry) {
      return {
        folderDiscNumber: entry.parse.number,
        total: entry.parse.total,
        folderDiscTitle: entry.parse.discTitle,
        confidence: entry.confidence,
        albumDir: dirname(cursor),
      };
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  // 3. Flat-prefix subdivision of the file's own directory.
  const flat = flatSubdivisions.get(dir)?.get(item.path);
  if (flat !== undefined) {
    return {
      folderDiscNumber: flat,
      total: undefined,
      folderDiscTitle: undefined,
      confidence: "medium",
      albumDir: dir,
    };
  }
  return undefined;
}

/** The folder-derived album title for a directory, when evidence exists. */
export function folderIdentity(
  dir: string,
  confirmedDiscs: ConfirmedDiscs,
  scanRoot: string | undefined,
): FolderIdentity | undefined {
  // The file's own directory is the album folder unless it parses as a
  // confirmed disc folder (beets: any folder with audio is an album).
  const own = confirmedDiscs.get(dir);
  if (!own) {
    const title = basename(dir);
    return title ? { title, titleSource: dir } : undefined;
  }
  // Own directory is a disc folder: an embedded name yields its stripped
  // title; otherwise the title is the parent's basename — and a parent that is
  // the scan root provides no title evidence (bare "CD1/" at the scan root is
  // unmatched).
  if (own.parse.title !== undefined) {
    return { title: own.parse.title, titleSource: dirname(dir) };
  }
  const source = dirname(dir);
  if (source === scanRoot || source === dir) return undefined;
  const title = basename(source);
  return title ? { title, titleSource: source } : undefined;
}
