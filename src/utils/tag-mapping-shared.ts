/**
 * Shared key sets for the typed PropertyMap bridge (taglib-saq6 split).
 *
 * Read and write halves must agree on which camelCase fields are basic and
 * which are numeric; keeping the tables here makes that one definition.
 */

import type { TagInput } from "../types.ts";

export const BASIC_PROPERTY_KEYS: Record<string, string> = {
  title: "title",
  artist: "artist",
  album: "album",
  comment: "comment",
  genre: "genre",
  date: "year",
  trackNumber: "track",
};

export const BASIC_FIELDS: Record<string, true> = {
  title: true,
  artist: true,
  album: true,
  comment: true,
  genre: true,
  year: true,
  date: true,
  track: true,
  trackNumber: true,
};

export const NUMERIC_FIELDS: Record<string, true> = {
  year: true,
  track: true,
  discNumber: true,
  totalTracks: true,
  totalDiscs: true,
  bpm: true,
};

/**
 * The complete writable TagInput surface. Structured read fields (pictures,
 * ratings, lyrics, chapters, bext/bextData, ixml) and extraProperties have
 * their own channels and must never be normalized into text properties.
 */
const WRITABLE_TAG_INPUT: { readonly [K in keyof TagInput]-?: true } = {
  title: true,
  artist: true,
  album: true,
  comment: true,
  genre: true,
  year: true,
  date: true,
  track: true,
  trackNumber: true,
  appleSoundCheck: true,
  appleGaplessInfo: true,
  albumArtist: true,
  composer: true,
  conductor: true,
  copyright: true,
  encodedBy: true,
  isrc: true,
  lyricist: true,
  titleSort: true,
  artistSort: true,
  albumSort: true,
  albumArtistSort: true,
  composerSort: true,
  label: true,
  subtitle: true,
  producer: true,
  originalArtist: true,
  originalAlbum: true,
  originalDate: true,
  acoustidFingerprint: true,
  acoustidId: true,
  musicbrainzTrackId: true,
  musicbrainzReleaseId: true,
  musicbrainzArtistId: true,
  musicbrainzReleaseGroupId: true,
  releaseType: true,
  releaseCountry: true,
  releaseStatus: true,
  itunesAdvisory: true,
  advisory: true,
  replayGainTrackGain: true,
  replayGainTrackPeak: true,
  replayGainAlbumGain: true,
  replayGainAlbumPeak: true,
  r128TrackGain: true,
  r128AlbumGain: true,
  discNumber: true,
  totalTracks: true,
  totalDiscs: true,
  bpm: true,
  compilation: true,
};

export function isWritableTagInputField(field: string): boolean {
  return Object.hasOwn(WRITABLE_TAG_INPUT, field);
}
