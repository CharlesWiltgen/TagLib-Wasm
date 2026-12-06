/**
 * Disc-folder name recognition (pure grammar, taglib-ys7m split).
 *
 * Standalone recognizer: classifies a directory name as a disc folder and
 * corroborates gated names against siblings. No Wasm, no I/O — this module
 * is part of the disc-folder subpath's pure graph (taglib-cd7b).
 */

import type {
  DiscConfidence,
  DiscFolderInfo,
  DiscParse,
} from "./album-types.ts";
import { parseDiscName } from "./disc-name-parse.ts";

export { parseDiscName } from "./disc-name-parse.ts";

export function dirname(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i === -1 ? path : path.slice(0, i);
}

export function baseConfidence(parse: DiscParse): DiscConfidence {
  switch (parse.kind) {
    case "exact":
      // Word/roman numerals are only low-confidence evidence.
      return parse.digit ? "high" : "low";
    case "embedded":
      return "medium";
    case "volume":
      return "medium";
    case "bonus":
    case "bare":
      return "low";
  }
}

/**
 * Recognize a directory name as a disc folder. Standalone — it only
 * classifies the name; it does not resolve the folder to its parent (use
 * the album result's per-file `albumDir` for that). Returns undefined for
 * non-disc names. Plain "Bonus" and "Extras" are never discs by name.
 */
export function discFolderInfo(name: string): DiscFolderInfo | undefined {
  const parse = parseDiscName(name);
  if (!parse) return undefined;
  return {
    kind: parse.kind,
    gated: parse.gated,
    number: parse.number,
    total: parse.total,
    title: parse.title,
    discTitle: parse.discTitle,
    confidence: parse.gated ? "low" : baseConfidence(parse),
  };
}
