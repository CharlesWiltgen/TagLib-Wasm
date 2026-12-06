/**
 * Disc assembly and finalization (spec steps 6-7, taglib-ys7m split).
 *
 * Each file resolves to a disc number: the common tag value among its
 * directory's files (missing abstains, disagreement falls back to the
 * folder), else the folder evidence (own disc parse, ancestor, or flat
 * filename prefix). Files resolving to the SAME number merge into one
 * AlbumDisc, with tagDiscNumber recomputed over the merged set.
 */

import { dirname } from "./folder-disc.ts";
import type {
  AlbumAccumulator,
  AlbumDisc,
  AlbumGroup,
  AlbumGroupItem,
} from "./album-types.ts";

/** Common nonzero value among tagged files; missing abstains, disagreement -> undefined. */
function commonPositive(values: (number | undefined)[]): number | undefined {
  const present = values.filter((v): v is number => v !== undefined && v > 0);
  return present.length > 0 && present.every((v) => v === present[0])
    ? present[0]
    : undefined;
}

/** Resolve every file's disc number: directory tag common, else folder evidence. */
function resolveDiscNumbers(
  acc: AlbumAccumulator,
): Map<string, number | undefined> {
  // Directory-level tag common, resolved per file (flat-prefix evidence
  // assigns different numbers to files in the same directory).
  const dirTagCommon = new Map<string, number | undefined>();
  const resolvedByFile = new Map<string, number | undefined>();
  for (const item of acc.items) {
    const dir = dirname(item.path);
    if (!dirTagCommon.has(dir)) {
      const tagged = acc.items
        .filter((i) => dirname(i.path) === dir)
        .map((i) => i.tags.discNumber);
      dirTagCommon.set(dir, commonPositive(tagged));
    }
    const evidence = acc.evidence.get(item.path);
    resolvedByFile.set(
      item.path,
      dirTagCommon.get(dir) ?? evidence?.folderDiscNumber,
    );
  }
  return resolvedByFile;
}

/** Group items into discs; items without evidence are returned separately. */
function groupItemsByDisc(
  acc: AlbumAccumulator,
  resolvedByFile: Map<string, number | undefined>,
): { discs: Map<string, AlbumDisc>; noEvidenceItems: AlbumGroupItem[] } {
  const discs = new Map<string, AlbumDisc>();
  const noEvidenceItems: AlbumGroupItem[] = [];
  for (const item of acc.items) {
    const evidence = acc.evidence.get(item.path);
    if (evidence === undefined) {
      noEvidenceItems.push(item);
      continue;
    }
    const resolved = resolvedByFile.get(item.path);
    const discKey =
      resolved === undefined ? `dir:${dirname(item.path)}` : String(resolved);
    let disc = discs.get(discKey);
    if (!disc) {
      disc = {
        discNumber: resolved,
        totalDiscs: evidence.total,
        folderDiscNumber: evidence.folderDiscNumber,
        folderDiscTitle: evidence.folderDiscTitle,
        tagDiscNumber: undefined,
        confidence: evidence.confidence,
        items: [],
      };
      discs.set(discKey, disc);
    }
    disc.items.push(item);
  }
  return { discs, noEvidenceItems };
}

/** Files with no disc evidence join the lowest-numbered disc, if any. */
function joinUnassignedItems(
  discs: Map<string, AlbumDisc>,
  noEvidenceItems: AlbumGroupItem[],
): void {
  if (noEvidenceItems.length === 0) return;
  const numbered = [...discs.values()]
    .filter((d) => d.folderDiscNumber !== undefined)
    .sort((a, b) => a.folderDiscNumber! - b.folderDiscNumber!);
  if (numbered.length > 0) {
    numbered[0].items.push(...noEvidenceItems);
    return;
  }
  // An album with no numbered disc holds all files in one unnumbered disc.
  const key = "dir:__none__";
  let disc = discs.get(key);
  if (!disc) {
    disc = {
      discNumber: undefined,
      totalDiscs: undefined,
      folderDiscNumber: undefined,
      folderDiscTitle: undefined,
      tagDiscNumber: undefined,
      confidence: "high",
      items: [],
    };
    discs.set(key, disc);
  }
  disc.items.push(...noEvidenceItems);
}

/** tagDiscNumber over the merged set, then each item's resolved disc number. */
function finalizeDiscNumbers(discs: Map<string, AlbumDisc>): void {
  for (const disc of discs.values()) {
    const common = commonPositive(disc.items.map((i) => i.tags.discNumber));
    disc.tagDiscNumber = common;
    disc.discNumber = common ?? disc.folderDiscNumber;
    for (const item of disc.items) item.discNumber = disc.discNumber;
  }
}

/** totalDiscs: common tag over the whole album -> "of N" -> max sibling. */
function finalizeTotalDiscs(
  acc: AlbumAccumulator,
  discs: Map<string, AlbumDisc>,
): void {
  const commonTotal = commonPositive(acc.items.map((i) => i.tags.totalDiscs));
  const ofN = [...discs.values()]
    .map((d) => d.totalDiscs)
    .find((t) => t !== undefined);
  const maxSibling =
    [...discs.values()]
      .map((d) => d.discNumber)
      .filter((n): n is number => n !== undefined)
      .reduce((a, b) => Math.max(a, b), 0) || undefined;
  for (const disc of discs.values()) {
    disc.totalDiscs = commonTotal ?? ofN ?? maxSibling;
  }
}

/** Step 7: sort discs by (number, folder title), items by (track, path). */
function sortDiscs(discs: Map<string, AlbumDisc>): AlbumDisc[] {
  const sorted = [...discs.values()].sort((a, b) => {
    const an = a.discNumber ?? -1;
    const bn = b.discNumber ?? -1;
    if (an !== bn) return an - bn;
    return (a.folderDiscTitle ?? "").localeCompare(b.folderDiscTitle ?? "");
  });
  for (const disc of sorted) {
    disc.items.sort((a, b) => {
      const at = a.tags.track ?? Infinity;
      const bt = b.tags.track ?? Infinity;
      if (at !== bt) return at - bt;
      return a.path.localeCompare(b.path);
    });
  }
  return sorted;
}

/** Assemble discs per album, then sort discs and items (steps 6-7). */
export function assembleDiscs(
  albums: Map<AlbumAccumulator["key"], AlbumAccumulator>,
): AlbumGroup[] {
  const groups: AlbumGroup[] = [];
  for (const acc of albums.values()) {
    const resolvedByFile = resolveDiscNumbers(acc);
    const { discs, noEvidenceItems } = groupItemsByDisc(acc, resolvedByFile);
    joinUnassignedItems(discs, noEvidenceItems);
    finalizeDiscNumbers(discs);
    finalizeTotalDiscs(acc, discs);
    const sortedDiscs = sortDiscs(discs);
    const flags = acc.items
      .map((i) => i.tags.compilation)
      .filter((c): c is boolean => c !== undefined);
    const compilation =
      flags.length > 0 && flags.every((f) => f === flags[0])
        ? flags[0]
        : undefined;
    const albumDirs = new Set(acc.items.map((i) => i.albumDir));
    const directory = albumDirs.size === 1 ? [...albumDirs][0] : acc.directory;

    groups.push({
      key: acc.key,
      albumArtist: acc.albumArtist,
      album: acc.album,
      source: acc.source,
      compilation,
      directory,
      discs: sortedDiscs,
      items: sortedDiscs.flatMap((d) => d.items),
    });
  }
  return groups;
}
