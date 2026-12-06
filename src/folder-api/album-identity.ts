/**
 * Album identity resolution (spec step 5, taglib-ys7m split).
 *
 * Tags are authority: key on normalized (albumArtist, album), folding generic
 * album artists into an album-only key. Untagged files fall back to a folder
 * walk, and folder-derived groups merge into matching tag-keyed groups.
 */

import { dirname } from "./folder-disc.ts";
import type { AudioFileMetadata } from "./types.ts";
import type {
  AlbumAccumulator,
  AlbumGroupKey,
  FileDiscEvidence,
  OkItem,
} from "./album-types.ts";
import {
  type ConfirmedDiscs,
  type FolderIdentity,
  evidenceFor,
  folderIdentity,
} from "./album-evidence.ts";

function normalizeKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function isGenericAlbumArtist(albumArtist: string | undefined): boolean {
  if (!albumArtist || albumArtist.trim() === "") return true;
  const n = normalizeKey(albumArtist);
  return n === "various artists" || n === "va";
}

export interface AlbumIdentity {
  albums: Map<AlbumGroupKey, AlbumAccumulator>;
  unmatched: AudioFileMetadata[];
}

/** Record a file on an accumulator with its resolved albumDir/discNumber. */
function appendItem(
  acc: AlbumAccumulator,
  item: OkItem,
  evidence: FileDiscEvidence | undefined,
  dir: string,
): void {
  acc.evidence.set(item.path, evidence);
  acc.items.push({
    ...item.metadata,
    albumDir: evidence?.albumDir ?? dir,
    discNumber: evidence?.folderDiscNumber,
  });
}

/** Add a tagged file to its normalized (albumArtist, album) group. */
function addTaggedItem(
  item: OkItem,
  albums: Map<AlbumGroupKey, AlbumAccumulator>,
  confirmedDiscs: ConfirmedDiscs,
  flatSubdivisions: Map<string, Map<string, number>>,
): void {
  const dir = dirname(item.path);
  const albumTag = item.tags.album?.[0]?.trim();
  if (!albumTag) return;
  const albumArtistTag = item.tags.albumArtist?.[0]?.trim();
  const generic = isGenericAlbumArtist(albumArtistTag);
  const artistPart = generic ? "" : normalizeKey(albumArtistTag ?? "");
  const key = `${artistPart}::${normalizeKey(albumTag)}` as AlbumGroupKey;
  let acc = albums.get(key);
  if (!acc) {
    acc = {
      key,
      album: albumTag,
      albumArtist: generic ? undefined : albumArtistTag,
      source: "tags",
      directory: undefined,
      items: [],
      evidence: new Map(),
    };
    albums.set(key, acc);
  }
  appendItem(
    acc,
    item,
    evidenceFor(item, confirmedDiscs, flatSubdivisions),
    dir,
  );
}

/** Add an untagged file to its folder-derived album group. */
function addFolderItem(
  item: OkItem,
  dir: string,
  identity: FolderIdentity,
  albums: Map<AlbumGroupKey, AlbumAccumulator>,
  confirmedDiscs: ConfirmedDiscs,
  flatSubdivisions: Map<string, Map<string, number>>,
): void {
  const key = `${identity.titleSource}::${normalizeKey(
    identity.title,
  )}` as AlbumGroupKey;
  let acc = albums.get(key);
  if (!acc) {
    acc = {
      key,
      album: identity.title,
      albumArtist: undefined,
      source: "folder",
      directory: identity.titleSource,
      items: [],
      evidence: new Map(),
    };
    albums.set(key, acc);
  }
  appendItem(
    acc,
    item,
    evidenceFor(item, confirmedDiscs, flatSubdivisions),
    dir,
  );
}

/**
 * Mixed folders: an untagged folder-derived group merges into a tag-keyed
 * group when normalized titles match and the tag-keyed files live under the
 * folder group's album directory (its title source — the parent that hosts
 * the disc folders). The tag key and source "tags" win.
 */
function mergeMixedFolders(albums: Map<AlbumGroupKey, AlbumAccumulator>): void {
  for (const [key, acc] of albums) {
    if (acc.source === "tags") continue;
    for (const other of albums.values()) {
      if (other === acc || other.source !== "tags") continue;
      if (normalizeKey(other.album) !== normalizeKey(acc.album)) continue;
      const albumDir = acc.directory;
      const sharesChain =
        albumDir !== undefined &&
        other.items.some((o) => {
          const od = dirname(o.path);
          return od === albumDir || od.startsWith(albumDir + "/");
        });
      if (!sharesChain) continue;
      for (const item of acc.items) {
        other.items.push(item);
        other.evidence.set(item.path, acc.evidence.get(item.path));
      }
      albums.delete(key);
      break;
    }
  }
}

/**
 * Build the album map (spec step 5): tag-keyed groups first, folder fallback
 * for untagged files, then mixed-folder merges into tag-keyed groups.
 */
export function buildAlbumIdentity(
  okItems: OkItem[],
  confirmedDiscs: ConfirmedDiscs,
  flatSubdivisions: Map<string, Map<string, number>>,
  options: { scanRoot?: string | undefined; useFolderFallback: boolean },
): AlbumIdentity {
  const albums = new Map<AlbumGroupKey, AlbumAccumulator>();
  const unmatched: AudioFileMetadata[] = [];

  for (const item of okItems) {
    const albumTag = item.tags.album?.[0]?.trim();
    if (albumTag) {
      addTaggedItem(item, albums, confirmedDiscs, flatSubdivisions);
      continue;
    }

    if (!options.useFolderFallback) {
      unmatched.push(item.metadata);
      continue;
    }
    const dir = dirname(item.path);
    const identity = folderIdentity(dir, confirmedDiscs, options.scanRoot);
    if (!identity) {
      unmatched.push(item.metadata);
      continue;
    }
    addFolderItem(
      item,
      dir,
      identity,
      albums,
      confirmedDiscs,
      flatSubdivisions,
    );
  }

  mergeMixedFolders(albums);
  return { albums, unmatched };
}
