/**
 * @fileoverview One FileHandle over the per-owner structure.
 *
 * Both backends share this class. A transport supplies only storage access:
 * read the decoded snapshot from the current bytes/path, and write a computed
 * diff into a new snapshot. Every setter mutates the structure; `save` diffs
 * it against the loaded baseline, sends exactly the changed owners/channels,
 * and swaps the post-write snapshot in. A failed write leaves the structure
 * unchanged.
 */

import type {
  FileHandle,
  RawChapter,
  RawEventTimingCodes,
  RawId3v2Frame,
  RawLyrics,
  RawPicture,
  RawSynchronizedLyrics,
} from "../wasm.ts";
import type { BasicTagData, RawMP4FreeformItem } from "../types/tags.ts";
import type {
  EditedFieldValues,
  MP4AtomEditWire,
} from "../types/mp4-atom-edits.ts";
import type { AudioProperties, SaveOptions } from "../types.ts";
import { id3SaveDirectives } from "../types/save-options.ts";
import type { PropertyMap } from "../types.ts";
import {
  fromTagLibKey,
  mp4FreeformAtomNames,
  remapKeysFromTagLib,
  toTagLibKey,
} from "../constants/properties.ts";
import { preserveEmptyValues } from "../runtime/wasi-adapter/tag-keys.ts";
import { isControlKey } from "../utils/control-keys.ts";
import * as audio from "../runtime/wasi-adapter/audio-properties.ts";
import * as fields from "../runtime/wasi-adapter/structured-fields.ts";
import * as props from "../runtime/wasi-adapter/property-surface.ts";
import { bytesOf } from "./structure-state.ts";
import {
  attachStructure,
  editPair,
  effectiveTags,
  mp4AtomDelta,
  mp4ChangedAtoms,
  mp4RatingState,
  pairKindOf,
  primaryOwner,
  propertyTargets,
  refreshDerived,
  removeMp4ItemStructure,
  setMp4FreeformStructure,
  setMp4ItemStructure,
  setMp4RatingAtom,
  structureCommitted,
  structureDiff,
  structureTags,
  writeScalar,
  writeToOwners,
  type OwnerDelta,
  type PairEdit,
} from "./structure-state.ts";
import {
  FileOperationError,
  InvalidFormatError,
  MetadataError,
} from "../errors.ts";

/** Storage access only: the structure is shared, the bytes are not. */
export interface StructureTransport {
  readSnapshot(): Record<string, unknown>;
  savePayload(payload: Record<string, unknown>): boolean;
  getBuffer(): Uint8Array;
  isPathMode(): boolean;
  /** Raw ID3v2 frames from the file itself (staged edits overlay these). */
  readId3v2Frames(id: string): RawId3v2Frame[];
  destroy(): void;
}

/** The structured channels and their wire keys, in fixed order. */
const CHANNELS: readonly {
  name: keyof StructureChannelState;
  keys: readonly string[];
}[] = [
  { name: "pictures", keys: ["pictures"] },
  { name: "ratings", keys: ["ratings"] },
  { name: "chapters", keys: ["chapters", "_mp4ChapterStyle"] },
  { name: "synchronizedLyrics", keys: ["synchronizedLyrics"] },
  { name: "eventTimingCodes", keys: ["eventTimingCodes"] },
  { name: "bextData", keys: ["bextData"] },
  { name: "ixml", keys: ["ixml"] },
];

interface StructureChannelState {
  pictures?: RawPicture[];
  ratings?: { rating: number; email?: string; counter?: number }[];
  lyrics?: RawLyrics[];
  chapters?: { chapters: RawChapter[]; style: string };
  synchronizedLyrics?: RawSynchronizedLyrics[];
  eventTimingCodes?: RawEventTimingCodes | null;
  bextData?: Uint8Array | null;
  ixml?: string | null;
}

const CHANNEL_BASE_KEY = "_channelBase";

function channelSnapshot(tagData: Record<string, unknown>): string {
  const state: Record<string, unknown> = {};
  for (const channel of CHANNELS) {
    state[channel.name] = channel.keys.map((key) => tagData[key]);
  }
  return JSON.stringify(state);
}

interface PairComponent {
  family: "track" | "disc";
  total: boolean;
  /** The synthetic `track`/`disc` keys: a typed numerator, not raw text. */
  typed: boolean;
}

/** The pair component one property key names, if any. */
function componentKey(key: string): PairComponent | undefined {
  if (key === "track") return { family: "track", total: false, typed: true };
  if (key === "disc") return { family: "disc", total: false, typed: true };
  const wire = toTagLibKey(fromTagLibKey(key)).toUpperCase();
  if (wire === "TRACKNUMBER" || wire === "TRACKNUM" || wire === "TRACK")
    return { family: "track", total: false, typed: false };
  if (wire === "DISCNUMBER")
    return { family: "disc", total: false, typed: false };
  if (wire === "TRACKTOTAL" || wire === "TOTALTRACKS")
    return { family: "track", total: true, typed: false };
  if (wire === "DISCTOTAL" || wire === "TOTALDISCS")
    return { family: "disc", total: true, typed: false };
  return undefined;
}

/** Canonical spellings outrank aliases, which outrank a synthetic typed key. */
function componentRank(key: string, component: PairComponent): number {
  if (component.typed) return 0;
  const upper = key.toUpperCase();
  const canonical =
    upper === "TRACKNUMBER" ||
    upper === "TRACKTOTAL" ||
    upper === "DISCNUMBER" ||
    upper === "DISCTOTAL" ||
    key === "trackNumber" ||
    key === "discNumber" ||
    key === "totalTracks" ||
    key === "totalDiscs";
  return canonical ? 2 : 1;
}

interface PairEntry {
  family: "track" | "disc";
  raw?: string[];
  number?: string[];
  total?: string[];
}

function pairEntries(
  entries: Readonly<Record<string, readonly string[] | undefined>>,
): PairEntry[] {
  const numerators = new Map<
    "track" | "disc",
    { rank: number; values: string[]; typed: boolean }
  >();
  const totals = new Map<
    "track" | "disc",
    { rank: number; values: string[] }
  >();
  for (const [key, values] of Object.entries(entries)) {
    if (values === undefined) continue;
    const component = componentKey(key);
    if (component === undefined) continue;
    const rank = componentRank(key, component);
    if (component.total) {
      const current = totals.get(component.family);
      // Higher rank wins; equal ranks keep the later supplied spelling.
      if (current === undefined || rank >= current.rank) {
        totals.set(component.family, { rank, values: [...values] });
      }
      continue;
    }
    const current = numerators.get(component.family);
    if (current !== undefined && current.rank > rank) continue;
    numerators.set(component.family, {
      rank,
      values: [...values],
      typed: component.typed,
    });
  }
  const out: PairEntry[] = [];
  for (const family of ["track", "disc"] as const) {
    const numerator = numerators.get(family);
    const total = totals.get(family)?.values;
    if (numerator === undefined && total === undefined) continue;
    out.push({
      family,
      ...(numerator === undefined
        ? {}
        : numerator.typed
          ? { number: numerator.values }
          : { raw: numerator.values }),
      ...(total === undefined ? {} : { total }),
    });
  }
  return out;
}

function groupDelta(
  deltas: readonly OwnerDelta[],
): Record<string, Record<string, string[]>> {
  const grouped: Record<string, Record<string, string[]>> = {};
  for (const delta of deltas) {
    const owner = (grouped[delta.owner] ??= {});
    for (const entry of delta.entries) owner[entry.key] = [...entry.values];
  }
  return grouped;
}

/** @internal Base class; the WASI and Emscripten handles extend it. */
export class StructureFileHandle implements FileHandle {
  protected tagData: Record<string, unknown> | null = null;
  /** The snapshot as loaded, for the post-write swap decision. */
  private loadedBytes: Uint8Array | null = null;
  protected readonly transport: StructureTransport;
  private destroyed = false;

  constructor(transport: StructureTransport) {
    this.transport = transport;
  }

  private check(): void {
    if (this.destroyed) {
      throw new Error("FileHandle has been destroyed");
    }
  }

  protected get data(): Record<string, unknown> {
    return (this.tagData ??= attachStructure({}));
  }

  private refresh(tagData: Record<string, unknown>): void {
    this.tagData = tagData;
  }

  private readSnapshot(): void {
    const raw = this.transport.readSnapshot();
    this.tagData = attachStructure(
      preserveEmptyValues(remapKeysFromTagLib(raw)),
    );
    this.tagData[CHANNEL_BASE_KEY] = channelSnapshot(this.tagData);
  }

  loadFromBuffer(data: Uint8Array): boolean {
    this.check();
    this.loadedBytes = data;
    try {
      this.readSnapshot();
    } catch (error) {
      // Buffer input the native reader cannot decode is not a readable audio
      // file, whatever the transport's failure detail. Path input keeps its
      // I/O distinction (a missing path is not a format error).
      if (error instanceof FileOperationError) {
        throw new InvalidFormatError(
          "File may be corrupted or in an unsupported format",
          data.length,
          { cause: error },
        );
      }
      throw error;
    }
    return true;
  }

  loadFromPath(_path: string): boolean {
    this.check();
    this.readSnapshot();
    return true;
  }

  isValid(): boolean {
    this.check();
    return this.tagData !== null;
  }

  save(options?: SaveOptions): boolean {
    this.check();
    const payload = this.savePayload(options);
    if (!this.transport.savePayload(payload)) return false;
    // The committed bytes become the loaded structure (the snapshot swap).
    this.readSnapshot();
    this.loadedBytes = this.transport.getBuffer();
    return true;
  }

  /** The diff the save writes: changed owners, channels, atoms, raw frames. */
  private savePayload(options?: SaveOptions): Record<string, unknown> {
    const tagData = this.data;
    const payload: Record<string, unknown> = {};
    // The MP4 pair components ride the exact atom edits; their staged `_tags`
    // values exist only so a later bare numerator can inherit a staged total.
    // Sending them through the property map would create freeform TRACKTOTAL
    // atoms and duplicate the pair write.
    const owners = structureDiff(tagData)
      .map((delta) =>
        delta.owner === "MP4"
          ? {
              ...delta,
              entries: delta.entries.filter(
                (entry) => !isMp4PairComponentKey(entry.key),
              ),
            }
          : delta,
      )
      .filter((delta) => delta.entries.length > 0);
    if (owners.length > 0) payload._owners = owners;
    const base =
      typeof tagData[CHANNEL_BASE_KEY] === "string"
        ? tagData[CHANNEL_BASE_KEY]
        : "";
    const now = channelSnapshot(tagData);
    if (base !== now) {
      const baseState = JSON.parse(base || "{}") as Record<string, unknown[]>;
      for (const channel of CHANNELS) {
        const current = channel.keys.map((key) => tagData[key]);
        const previous = baseState[channel.name] ?? [];
        if (JSON.stringify(current) === JSON.stringify(previous)) continue;
        for (const [index, key] of channel.keys.entries()) {
          if (current[index] !== undefined) payload[key] = current[index];
        }
      }
    }
    const rawFrames = tagData.id3v2Frames as
      | Record<string, Uint8Array[]>
      | undefined;
    if (rawFrames !== undefined) payload.id3v2Frames = rawFrames;
    if (tagData._stripId3 !== undefined) payload._stripId3 = tagData._stripId3;
    const atoms = mp4AtomDelta(tagData);
    const pending = Array.isArray(tagData._mp4AtomEdits)
      ? (tagData._mp4AtomEdits as readonly unknown[])
      : [];
    if (atoms.length > 0 || pending.length > 0) {
      payload._mp4AtomEdits = [
        ...atoms.map((edit) => [edit.key, edit.type, edit.values]),
        ...pending,
      ];
    }
    // A CLEARED key must not supply a creation name: the C++ restore would
    // move an existing atom onto it, resurrecting the value the clear removed.
    const mp4Keys = owners
      .filter((owner) => owner.owner === "MP4")
      .flatMap((owner) =>
        owner.entries
          .filter((entry) => entry.values.length > 0)
          .map((entry) => entry.key),
      );
    const names = mp4FreeformAtomNames(mp4Keys);
    if (names.length > 0) payload._mp4ItemNames = [...new Set(names)];
    if (options !== undefined)
      Object.assign(payload, id3SaveDirectives(options));
    return payload;
  }

  getFormat(): string {
    this.check();
    return audio.getFormat(this.tagData, this.transport.getBuffer());
  }

  getProperties(): Record<string, string[]> {
    this.check();
    const result = props.getProperties(this.tagData);
    const ratings = this.getRatings();
    if (ratings.length > 0) {
      result.RATING = ratings.map((entry) => String(entry.rating));
    }
    return result;
  }

  setProperties(properties: PropertyMap): void {
    this.check();
    const pairs = pairEntries(properties);
    const rest: Record<string, readonly string[]> = {};
    for (const [key, values] of Object.entries(properties)) {
      if (values === undefined) continue;
      if (componentKey(key) === undefined) rest[key] = values;
    }
    let next = this.data;
    for (const [key, values] of Object.entries(rest)) {
      if (isControlKey(key)) continue;
      const wire = toTagLibKey(fromTagLibKey(key));
      const cleared = values.length === 0;
      next = writeToOwners(
        next,
        propertyTargets(next),
        wire,
        cleared ? null : [...values],
      );
    }
    for (const pair of pairs) {
      next = editPair(next, pairEdit(pair, "property"));
    }
    this.refresh(next);
  }

  getProperty(key: string): string {
    this.check();
    const wire = toTagLibKey(fromTagLibKey(key));
    if (pairKindOf(this.data) === "mp4") {
      const tags = effectiveTags(this.data);
      return tags[primaryOwner(this.data)]?.[wire]?.[0] ?? "";
    }
    const values = props.getProperties(this.tagData)[wire];
    return values?.[0] ?? "";
  }

  setProperty(key: string, value: string): void {
    this.check();
    const component = componentKey(key);
    if (component !== undefined) {
      const clear = value === "";
      const supplied = clear ? [] : [value];
      const edit: PairEdit = {
        family: component.family,
        scope: "property",
        ...(component.total
          ? { total: supplied }
          : component.typed
            ? { number: supplied }
            : { raw: supplied }),
        ...(clear
          ? component.total
            ? { totalClear: true }
            : { numeratorClear: true }
          : {}),
      };
      this.refresh(editPair(this.data, edit));
      return;
    }
    this.setProperties({ [key]: value === "" ? [] : [value] });
  }

  isMP4(): boolean {
    this.check();
    return audio.isMP4(this.tagData, this.transport.getBuffer());
  }

  getMP4Item(key: string): string {
    this.check();
    if (key.startsWith("----:")) {
      const item = this.freeform().find((entry) => atomName(entry) === key);
      return item === undefined || item.type !== 1
        ? ""
        : decodeText(item.value);
    }
    const entry = this.items()[key];
    return entry === undefined ? "" : entry.value;
  }

  setMP4Item(key: string, value: string): void {
    this.check();
    const family = key === "trkn" ? "track" : key === "disk" ? "disc" : null;
    if (family !== null) {
      this.refresh(
        editPair(this.data, {
          family,
          scope: "typed",
          raw: value === "" ? [] : [value],
        }),
      );
      return;
    }
    this.refresh(setMp4ItemStructure(this.data, key, value));
  }

  removeMP4Item(key: string): void {
    this.check();
    if (key === "trkn" || key === "disk") {
      this.refresh(
        editPair(this.data, {
          family: key === "trkn" ? "track" : "disc",
          scope: "typed",
          familyClear: true,
        }),
      );
      return;
    }
    this.refresh(removeMp4ItemStructure(this.data, key));
  }

  hasMP4Item(key: string): boolean {
    this.check();
    if (key.startsWith("----:")) {
      return this.freeform().some((entry) => atomName(entry) === key);
    }
    return this.items()[key] !== undefined;
  }

  getMP4FreeformItems(): RawMP4FreeformItem[] {
    this.check();
    return this.freeform().map((entry) => ({
      ...entry,
      value: bytesOf(entry.value),
    }));
  }

  setMP4FreeformItems(items: readonly RawMP4FreeformItem[]): void {
    this.check();
    this.refresh(setMp4FreeformStructure(this.data, items));
  }

  getMp4AtomEdits(): MP4AtomEditWire[] {
    const pending = Array.isArray(this.data._mp4AtomEdits)
      ? (this.data._mp4AtomEdits as readonly MP4AtomEditWire[])
      : [];
    return [
      ...mp4AtomDelta(this.data).map((edit): MP4AtomEditWire => [
        edit.key,
        edit.type,
        edit.values,
      ]),
      ...pending,
    ];
  }

  setMp4AtomEdits(edits: readonly MP4AtomEditWire[]): void {
    this.check();
    // Pending raw edits are validated by the native preflight at save time
    // (a malformed entry must fail the save, not throw here), so they are
    // carried verbatim and superseded by the next structural save.
    this.refresh({ ...this.data, _mp4AtomEdits: [...edits] });
  }

  getEditedFields(): EditedFieldValues {
    const out: Record<string, string[] | null> = {};
    const primary = primaryOwner(this.data);
    for (const delta of structureDiff(this.data)) {
      if (delta.owner !== primary) continue;
      for (const entry of delta.entries) {
        out[fromTagLibKey(entry.key)] =
          entry.values.length === 0 ? null : [...entry.values];
      }
    }
    return out;
  }

  getTagData(): BasicTagData {
    this.check();
    return props.getBasicTagData(this.tagData);
  }

  setTagData(data: Partial<BasicTagData>): void {
    this.check();
    let next = this.data;
    const { entries } = basicTagWriteEntries(data);
    const written = Object.keys(entries);
    const kind =
      written.length === 1 && written[0] === "comment"
        ? "comment"
        : "typedSetter";
    for (const [field, values] of Object.entries(entries)) {
      const wire = toTagLibKey(field);
      next = writeScalar(
        next,
        null,
        wire,
        values.length === 0 ? null : [...values],
        kind,
      );
    }
    if (data.track !== undefined) {
      next = editPair(next, {
        family: "track",
        scope: "typed",
        ...(data.track <= 0
          ? { familyClear: true }
          : { number: [String(data.track)] }),
      });
    }
    this.refresh(next);
  }

  isScalarMultiValue(field: string): boolean {
    this.check();
    return props.scalarMultiValues(this.tagData).has(field);
  }

  isFieldDirty(field: string): boolean | undefined {
    const channel = CHANNELS.find((entry) => entry.name === field);
    if (channel === undefined) return undefined;
    const rawBase = this.tagData?.[CHANNEL_BASE_KEY];
    const base = typeof rawBase === "string" ? rawBase : "";
    const baseState = JSON.parse(base || "{}") as Record<string, unknown[]>;
    const current = channel.keys.map((key) => this.tagData?.[key]);
    return JSON.stringify(current) !== JSON.stringify(baseState[field] ?? []);
  }

  getAudioProperties(): AudioProperties | null {
    this.check();
    return audio.getAudioProperties(this.tagData);
  }

  getBuffer(): Uint8Array {
    this.check();
    return this.transport.getBuffer();
  }

  isPathMode(): boolean {
    return this.transport.isPathMode();
  }

  /** Typed pair setter: `tag().setTrack(n[, total])` semantics. */
  setTrackNumber(value: number, total?: number): void {
    this.check();
    const edit: PairEdit =
      value <= 0
        ? { family: "track", scope: "typed", familyClear: true }
        : {
            family: "track",
            scope: "typed",
            number: [String(value)],
            ...(total === undefined
              ? {}
              : total > 0
                ? { total: [String(total)] }
                : { totalClear: true }),
          };
    this.refresh(editPair(this.data, edit));
  }

  getPictures(): RawPicture[] {
    return (
      this.channel<RawPicture[]>("pictures") ?? fields.getPictures(this.tagData)
    );
  }

  setPictures(pictures: RawPicture[]): void {
    this.refresh({
      ...this.data,
      pictures: pictures.map((picture) => ({
        ...picture,
        data: new Uint8Array(picture.data),
      })),
    });
  }

  addPicture(picture: RawPicture): void {
    const current = this.getPictures();
    this.setPictures([
      ...current,
      { ...picture, data: new Uint8Array(picture.data) },
    ]);
  }

  removePictures(): void {
    this.setPictures([]);
  }

  getChapters(): RawChapter[] {
    return (
      this.channel<{ chapters: RawChapter[] }>("chapters")?.chapters ??
      fields.getChapters(this.tagData)
    );
  }

  setChapters(chapters: RawChapter[], style: string): void {
    this.refresh({
      ...this.data,
      chapters: chapters.map((chapter) => ({ ...chapter })),
      _mp4ChapterStyle: style,
    });
  }

  getSynchronizedLyrics(): RawSynchronizedLyrics[] {
    return (
      this.channel<RawSynchronizedLyrics[]>("synchronizedLyrics") ??
      fields.getSynchronizedLyrics(this.tagData)
    );
  }

  setSynchronizedLyrics(entries: RawSynchronizedLyrics[]): void {
    this.refresh({
      ...this.data,
      synchronizedLyrics: entries.map((entry) => ({
        ...entry,
        lines: entry.lines.map((line) => ({ ...line })),
      })),
    });
  }

  getEventTimingCodes(): RawEventTimingCodes | undefined {
    const staged = this.channel<RawEventTimingCodes | null>("eventTimingCodes");
    if (staged !== undefined) return staged ?? undefined;
    return fields.getEventTimingCodes(this.tagData);
  }

  setEventTimingCodes(codes: RawEventTimingCodes | null): void {
    this.refresh({ ...this.data, eventTimingCodes: codes });
  }

  getBextData(): Uint8Array | undefined {
    const staged = this.channel<Uint8Array | null>("bextData");
    if (staged !== undefined) {
      return staged === null || staged.length === 0 ? undefined : staged;
    }
    return fields.getBextData(this.tagData);
  }

  setBextData(data: Uint8Array | null): void {
    this.refresh({
      ...this.data,
      bextData: data === null ? null : new Uint8Array(data),
    });
  }

  getIxml(): string | undefined {
    const staged = this.channel<string | null>("ixml");
    if (staged !== undefined) {
      return staged === null || staged === "" ? undefined : staged;
    }
    return fields.getIxml(this.tagData);
  }

  setIxml(data: string | null): void {
    this.refresh({ ...this.data, ixml: data });
  }

  getRatings(): { rating: number; email: string; counter: number }[] {
    if (pairKindOf(this.data) === "mp4") {
      const exact = mp4RatingState(this.data);
      if (exact.changed) {
        const rating =
          exact.value === undefined ? Number.NaN : Number(exact.value);
        return Number.isFinite(rating)
          ? [{ rating, email: "", counter: 0 }]
          : [];
      }
    }
    const staged = this.channel<StructureChannelState["ratings"]>("ratings");
    if (staged !== undefined) {
      return staged.map((entry) => ({
        rating: entry.rating,
        email: entry.email ?? "",
        counter: entry.counter ?? 0,
      }));
    }
    return fields.getRatings(this.tagData);
  }

  setRatings(
    ratings: { rating: number; email?: string; counter?: number }[],
  ): void {
    if (pairKindOf(this.data) === "mp4") {
      this.refresh(setMp4RatingAtom(this.data, ratings[0]?.rating));
      return;
    }
    this.refresh({
      ...this.data,
      ratings: ratings.map((entry) => ({ ...entry })),
    });
  }

  getLyrics(): RawLyrics[] {
    // A fresh read carries LYRICS as the owner's text property; setLyrics
    // stages the public RawLyrics shape so description/language survive until
    // the save. fields.getLyrics normalizes both.
    if (
      pairKindOf(this.data) === "mp4" &&
      mp4ChangedAtoms(this.data).has("©lyr")
    ) {
      const text =
        effectiveTags(this.data)[primaryOwner(this.data)]?.LYRICS?.[0] ?? "";
      return text === "" ? [] : [{ text, description: "", language: "" }];
    }
    return fields.getLyrics(this.tagData);
  }

  setLyrics(lyrics: RawLyrics[]): void {
    const staged = lyrics.map((entry) => ({ ...entry }));
    const texts = staged
      .map((entry) => entry.text)
      .filter((text) => text !== "");
    let next = writeToOwners(
      this.data,
      propertyTargets(this.data),
      "LYRICS",
      texts.length === 0 ? null : texts,
    );
    next = { ...next, lyrics: staged };
    this.refresh(next);
  }

  getId3v2Frames(id: string): RawId3v2Frame[] {
    const staged = (this.data.id3v2Frames ?? {}) as Record<
      string,
      Uint8Array[]
    >;
    if (staged[id] !== undefined) {
      return staged[id].map((body) => ({
        id,
        data: new Uint8Array(body),
      }));
    }
    return this.transport.readId3v2Frames(id);
  }

  setId3v2Frames(id: string, data: Uint8Array[]): void {
    const staged: Record<string, Uint8Array[]> = {
      ...(this.data.id3v2Frames as Record<string, Uint8Array[]> | undefined),
    };
    staged[id] = data.map((body) => new Uint8Array(body));
    this.refresh({ ...this.data, id3v2Frames: staged });
  }

  removeId3v2Frames(id: string): void {
    this.setId3v2Frames(id, []);
  }

  getStagedId3v2Frames(): Record<string, Uint8Array[]> | undefined {
    const staged = this.data.id3v2Frames as
      | Record<string, Uint8Array[]>
      | undefined;
    if (staged === undefined || Object.keys(staged).length === 0)
      return undefined;
    const copy: Record<string, Uint8Array[]> = {};
    for (const [id, bodies] of Object.entries(staged)) {
      copy[id] = bodies.map((body) => new Uint8Array(body));
    }
    return copy;
  }

  setStagedId3Strip(opts: { v1: boolean; v2: boolean }): void {
    this.stripId3Tags(opts);
  }

  hasId3Tags(): { v1: boolean; v2: boolean } {
    this.check();
    return fields.hasId3Tags(this.tagData);
  }

  stripId3Tags(opts: { v1: boolean; v2: boolean }): void {
    // The structure owns FLAC's ID3 presence (`id3Tags`), not only the
    // directive C++ applies at save: hasId3Tags() on this handle must show the
    // post-strip state, and two partial strips must accumulate.
    this.refresh(fields.stripId3Tags(this.data, opts) ?? this.data);
  }

  setMp4ItemRemovals(_removals: string[]): void {}

  setMp4ItemValues(_values: Record<string, string>): void {}

  getWriteRecord(): never {
    throw new Error("getWriteRecord was replaced by the structure diff");
  }

  /** The pending diff the ASGI-less save-as route transfers. */
  exportStructure(): Record<string, unknown> {
    this.check();
    return this.data;
  }

  adoptStructure(source: Record<string, unknown>): void {
    this.check();
    this.tagData = refreshDerived({
      ...this.data,
      _tags: cloneTags(source._tags),
      _tagsBase: cloneTags(source._tagsBase),
      ...channelKeys(source),
      _mp4Items: structuredClone(source._mp4Items ?? {}),
      _mp4Freeform: structuredClone(source._mp4Freeform ?? []),
      id3v2Frames: structuredClone(source.id3v2Frames ?? undefined),
      _stripId3: structuredClone(source._stripId3 ?? undefined),
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.transport.destroy();
    this.tagData = null;
    this.loadedBytes = null;
  }

  get destroyedFlag(): boolean {
    return this.destroyed;
  }

  private items(): Record<string, { value: string; property?: string }> {
    return (this.data._mp4Items ?? {}) as Record<
      string,
      { value: string; property?: string }
    >;
  }

  private freeform(): RawMP4FreeformItem[] {
    return (this.data._mp4Freeform ?? []) as RawMP4FreeformItem[];
  }

  private channel<T>(name: keyof StructureChannelState): T | undefined {
    return this.data[name] as T | undefined;
  }
}

/** Track/disc components a staged MP4 pair record may carry. */
function isMp4PairComponentKey(key: string): boolean {
  const wire = toTagLibKey(fromTagLibKey(key)).toUpperCase();
  return (
    wire === "TRACKNUMBER" ||
    wire === "TRACKTOTAL" ||
    wire === "TOTALTRACKS" ||
    wire === "DISCNUMBER" ||
    wire === "DISCTOTAL" ||
    wire === "TOTALDISCS"
  );
}

function pairEdit(pair: PairEntry, scope: "typed" | "property"): PairEdit {
  const numerator = pair.raw ?? pair.number;
  return {
    family: pair.family,
    scope,
    ...(pair.raw !== undefined ? { raw: pair.raw } : {}),
    ...(pair.number !== undefined ? { number: pair.number } : {}),
    ...(pair.total !== undefined ? { total: pair.total } : {}),
    totalSameOperation: numerator !== undefined && pair.total !== undefined,
    rawCompletePair:
      pair.raw !== undefined &&
      pair.raw.length === 1 &&
      pair.raw[0].includes("/"),
    ...(pair.total !== undefined && pair.total.length === 0
      ? { totalClear: true }
      : {}),
    ...(numerator !== undefined && numerator.length === 0
      ? { numeratorClear: true }
      : {}),
  };
}

const textDecoder = new TextDecoder();

function decodeText(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

/** The property entries a typed `tag()` setter carries. */
function basicTagWriteEntries(data: Partial<BasicTagData>): {
  entries: Record<string, string[]>;
} {
  const entries: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "number")
      entries[key] = value > 0 ? [String(value)] : [];
    else if (typeof value === "string" && value !== "") entries[key] = [value];
    else entries[key] = [];
  }
  return { entries };
}

function atomName(item: RawMP4FreeformItem): string {
  return `----:${item.mean}:${item.name}`;
}

function cloneTags(value: unknown): Record<string, Record<string, string[]>> {
  const tags = (value ?? {}) as Record<string, Record<string, string[]>>;
  const out: Record<string, Record<string, string[]>> = {};
  for (const [owner, values] of Object.entries(tags)) {
    out[owner] = {};
    for (const [key, list] of Object.entries(values))
      out[owner][key] = [...list];
  }
  return out;
}

function channelKeys(source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const channel of CHANNELS) {
    for (const key of channel.keys) {
      if (source[key] !== undefined) out[key] = source[key];
    }
  }
  return out;
}
