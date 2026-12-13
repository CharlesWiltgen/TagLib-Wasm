/**
 * Replay a captured pending-write record onto a fresh handle.
 *
 * This is the ONLY save reconstruction path. Every value comes from the
 * record, never from a getter on the editing handle, so a write the read API
 * cannot represent (a freshly created MP3 POPM/SYLT/ETCO, an MP4 chapter
 * style "both", an appended picture on a partial load) still replays exactly.
 *
 * Order is part of the contract (the pre-record reconstruct's order):
 * raw frames → pair intent → deferred DIIN writes → written properties →
 * structured channels → MP4 write directives → ID3 strip → exact atom log.
 */

import type { FileHandle } from "../../wasm.ts";
import type { MP4AtomEditWire } from "../../types/mp4-atom-edits.ts";
import type { BasicTagData } from "../../types/tags.ts";
import { isBasicTagField } from "../../utils/basic-tag.ts";
import {
  mp4FreeformAtomNames,
  toTagLibKey,
} from "../../constants/properties.ts";
import { deferredDiinWrites } from "../../utils/diin-intent.ts";
import { pairIntentWire } from "../../utils/pair-intent.ts";
import { MP4_ITEM_NAMES_KEY } from "../mp4-item-names.ts";
import { mp4PairTransfer } from "../mp4-pair-intent.ts";
import type { StructuredWriteRecord, WriteRecord } from "./types.ts";
import { scopedWriteEntries } from "./record.ts";

export function replayWriteRecord(
  target: FileHandle,
  record: WriteRecord,
): void {
  replayRawFrames(target, record);
  replayPairIntent(target, record);
  replayDeferredWrites(target, record);
  replayWrittenProperties(target, record);
  replayStructured(target, record.structured);
  replayMp4Directives(target, record);
  if (record.stagedId3Strip !== undefined) {
    target.setStagedId3Strip?.({ ...record.stagedId3Strip });
  }
  replayAtomEdits(target, record);
}

function replayRawFrames(target: FileHandle, record: WriteRecord): void {
  // FIRST: a grouped-frame preflight on an eager target must see a pending
  // raw removal before a typed TIPL/TMCL write against the replaced frame.
  for (const [id, bodies] of record.stagedId3v2Frames) {
    target.setId3v2Frames(
      id,
      bodies.map((body) => new Uint8Array(body)),
    );
  }
}

function replayPairIntent(target: FileHandle, record: WriteRecord): void {
  // The slots and MP4's exact baseline transfer directly (plan §D row 11);
  // re-staging them through setProperties would lose raw/typed provenance.
  target.setPairIntent(
    target.isMP4()
      ? mp4PairTransfer(record.pairIntent, record.mp4Baseline)
      : { entries: pairIntentWire(record.pairIntent) },
  );
}

function replayDeferredWrites(target: FileHandle, record: WriteRecord): void {
  // DIIN's last representable value BEFORE the final written value, so an
  // excluded final title/artist cannot erase the chunk on the rebuild. DIIN is
  // written by the scalar tag() setters only, so this is a typed write.
  for (const write of deferredDiinWrites(
    record.diinIntent,
    record.writtenFields,
  )) {
    if (write.key === "title" || write.key === "artist") {
      target.setTagData({ [write.key]: write.values[0] ?? "" });
    }
  }
}

function replayWrittenProperties(
  target: FileHandle,
  record: WriteRecord,
): void {
  // Each scope is replayed through its own TagLib entry point, interleaved by
  // seq: a field may carry BOTH a scalar broadcast and a later property-map
  // write, and each one owns different physical tags.
  for (const entry of scopedWriteEntries(record.writtenFields)) {
    if (entry.field === "lyrics" && record.structured.lyrics !== undefined) {
      // Lyrics ride their captured structured channel; replaying both would
      // write the USLT/©lyr twice.
      continue;
    }
    if (entry.tagSet) {
      const text = entry.values?.[0] ?? "";
      if (entry.field === "year") {
        target.setTagData({ year: Number.parseInt(text, 10) || 0 });
      } else if (isBasicTagField(entry.field)) {
        target.setTagData({ [entry.field]: text });
      } else {
        target.setProperties({
          [toTagLibKey(entry.field)]:
            entry.values === null ? [] : [...entry.values],
        });
      }
      continue;
    }
    target.setProperties({
      [toTagLibKey(entry.field)]:
        entry.values === null ? [] : [...entry.values],
    });
  }
  if (target.isMP4()) {
    const names = mp4FreeformAtomNames(
      [...record.writtenFields.keys()].map(toTagLibKey),
    );
    if (names.length > 0) {
      target.setProperties({ [MP4_ITEM_NAMES_KEY]: [...new Set(names)] });
    }
  }
}

function replayStructured(
  target: FileHandle,
  record: StructuredWriteRecord,
): void {
  for (const op of record.pictureOps) {
    if (op.kind === "set") {
      target.setPictures(op.pictures.map((picture) => ({ ...picture })));
    } else if (op.kind === "add") {
      target.addPicture({ ...op.picture });
    } else {
      target.removePictures();
    }
  }
  if (record.ratings !== undefined) {
    target.setRatings(record.ratings.map((entry) => ({ ...entry })));
  }
  if (record.lyrics !== undefined) {
    target.setLyrics(record.lyrics.map((entry) => ({ ...entry })));
  }
  if (record.chapters !== undefined) {
    target.setChapters(
      record.chapters.chapters.map((chapter) => ({ ...chapter })),
      record.chapters.style,
    );
  }
  if (record.synchronizedLyrics !== undefined) {
    target.setSynchronizedLyrics(
      record.synchronizedLyrics.map((entry) => ({
        ...entry,
        lines: entry.lines.map((line) => ({ ...line })),
      })),
    );
  }
  if (record.eventTimingCodes !== undefined) {
    target.setEventTimingCodes(
      record.eventTimingCodes === null
        ? null
        : {
            ...record.eventTimingCodes,
            events: record.eventTimingCodes.events.map((event) => ({
              ...event,
            })),
          },
    );
  }
  if (record.bextData !== undefined) {
    target.setBextData(
      record.bextData === null ? null : new Uint8Array(record.bextData),
    );
  }
  if (record.ixml !== undefined) target.setIxml(record.ixml);
}

function replayMp4Directives(target: FileHandle, record: WriteRecord): void {
  if (record.mp4ItemValues !== undefined) {
    target.setMp4ItemValues?.({ ...record.mp4ItemValues });
  }
  if (record.mp4ItemRemovals !== undefined) {
    target.setMp4ItemRemovals?.([...record.mp4ItemRemovals]);
  }
}

function replayAtomEdits(target: FileHandle, record: WriteRecord): void {
  // LAST: the exact-atom log overrides every property/structured effect, in
  // the order the live calls left it (ADR-010 decision 10).
  if (record.atomEdits.size === 0) return;
  const wire = [...record.atomEdits.values()].map((edit) => {
    const values: unknown = edit.values;
    return [
      edit.key,
      edit.type,
      // A test-only handle may carry a deliberately malformed entry to prove
      // the native reader rejects it; this replay must not become the
      // validator for it.
      Array.isArray(values)
        ? values.map((value: Uint8Array) => new Uint8Array(value))
        : values,
    ];
  });
  target.setMp4AtomEdits?.(wire as unknown as MP4AtomEditWire[]);
}
