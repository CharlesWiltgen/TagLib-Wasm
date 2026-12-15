/**
 * MP4 moov extent (taglib-saq6 split).
 */

import { be32 } from "./metadata-extent-util.ts";

/** One box header inside a container's payload. */
function boxAt(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  end: number,
): { type: string; size: number; header: number } | undefined {
  if (offset + 8 > end) return undefined;
  let size = view.getUint32(offset);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return undefined;
    size = Number(view.getBigUint64(offset + 8));
    header = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (!Number.isSafeInteger(size) || size < header || offset + size > end) {
    return undefined;
  }
  return {
    type: String.fromCodePoint(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    ),
    size,
    header,
  };
}

/** True when a `tref` child list contains a `chap` reference box. */
function hasChapChild(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
): boolean {
  let offset = start;
  while (offset < end) {
    const box = boxAt(bytes, view, offset, end);
    if (box === undefined) return false;
    // TagLib's chapter reader requires a chap payload with the 4-byte track id.
    if (box.type === "chap" && box.size >= 12) return true;
    offset += box.size;
  }
  return false;
}

/** True when any `trak` in the moov references a QuickTime chapter track. */
function hasChapterTrackRef(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
): boolean {
  let offset = start;
  while (offset < end) {
    const box = boxAt(bytes, view, offset, end);
    if (box === undefined) return false;
    if (box.type === "trak") {
      const trakEnd = offset + box.size;
      let child = offset + box.header;
      while (child < trakEnd) {
        const item = boxAt(bytes, view, child, trakEnd);
        if (item === undefined) break;
        if (
          item.type === "tref" &&
          hasChapChild(bytes, view, child + item.header, child + item.size)
        ) {
          return true;
        }
        child += item.size;
      }
    }
    offset += box.size;
  }
  return false;
}

/**
 * End of MP4's `moov` atom, which holds every tag. Top-level atoms are a flat
 * list of [32-bit size][4-char type]. A "faststart" file puts moov before the
 * media data and is cheap to verify; when moov sits behind a multi-megabyte
 * mdat it cannot be reached from the header window at all, and the window
 * stream's opaque gap hides it from TagLib — so that answers undefined.
 *
 * A moov with a QuickTime chapter track reference (`trak` -> `tref` -> `chap`)
 * also answers undefined: the chapter text samples live in an mdat at EOF at
 * absolute offsets (mp4qtchapterlist.cpp), so the windows cannot read or
 * rewrite them.
 */
/** TagLib top-level atom types whose payload it parses as child atoms. */
const MP4_CONTAINER_TYPES: Readonly<Record<string, true>> = {
  moov: true,
  udta: true,
  mdia: true,
  meta: true,
  ilst: true,
  stbl: true,
  minf: true,
  moof: true,
  traf: true,
  trak: true,
  stsd: true,
  stem: true,
};

interface AtomHeader {
  readonly type: string;
  readonly size: number;
  readonly headerLen: number;
}

/** Read one top-level atom header from the head or tail window at `offset`. */
function atomHeaderInWindows(
  header: Uint8Array,
  tail: Uint8Array,
  totalSize: number,
  offset: number,
): AtomHeader | undefined {
  const headLen = header.length;
  const tailStart = totalSize - tail.length;
  const sliceAt = (at: number, len: number): Uint8Array | undefined => {
    if (at < 0 || at + len > totalSize) return undefined;
    if (at + len <= headLen) return header.subarray(at, at + len);
    if (at >= tailStart) {
      return tail.subarray(at - tailStart, at - tailStart + len);
    }
    return undefined;
  };
  const fixed = sliceAt(offset, 8);
  if (fixed === undefined) return undefined;
  const view = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength);
  let size = view.getUint32(0);
  let headerLen = 8;
  if (size === 1) {
    const extended = sliceAt(offset + 8, 8);
    if (extended === undefined) return undefined;
    size = Number(
      new DataView(
        extended.buffer,
        extended.byteOffset,
        extended.byteLength,
      ).getBigUint64(0),
    );
    headerLen = 16;
  } else if (size === 0) {
    size = totalSize - offset;
  }
  if (
    !Number.isSafeInteger(size) ||
    size < headerLen ||
    offset + size > totalSize
  ) {
    return undefined;
  }
  return {
    type: String.fromCodePoint(fixed[4], fixed[5], fixed[6], fixed[7]),
    size,
    headerLen,
  };
}

/**
 * True when the windows make TagLib's top-level MP4 atom walk preserve the
 * properties a full read reports. Properties derive fallback bitrates from
 * `mdat` lengths, and the atom walker drops an unreadable atom and everything
 * after it, so every top-level header up to the media data must be readable
 * from a window and each container payload must not be cut by the opaque gap.
 * A trailing unreadable atom is accepted only after moov and an mdat were
 * already observed.
 */
export function mp4TopLevelAtomsObservable(
  header: Uint8Array,
  tail: Uint8Array,
  totalSize: number,
  start = 0,
): boolean {
  if (totalSize <= 0) return false;
  const headLen = header.length;
  const tailStart = totalSize - tail.length;
  let offset = start;
  let sawMoov = false;
  let sawMdat = false;
  while (offset + 8 <= totalSize) {
    const atom = atomHeaderInWindows(header, tail, totalSize, offset);
    if (atom === undefined) {
      // TagLib drops an unreadable trailing atom and everything after it.
      // That only preserves the measurements when moov and an mdat were
      // already observed before the gap.
      return sawMoov && sawMdat;
    }
    if (atom.type === "moov") sawMoov = true;
    if (atom.type === "mdat") sawMdat = true;
    if (MP4_CONTAINER_TYPES[atom.type] === true) {
      const payloadStart = offset + atom.headerLen;
      const payloadEnd = offset + atom.size;
      const inHead = payloadEnd <= headLen;
      const inTail = payloadStart >= tailStart && payloadEnd <= totalSize;
      if (!inHead && !inTail) return false;
    }
    offset += atom.size;
    if (offset >= totalSize) return offset === totalSize;
  }
  return true;
}

export function mp4MoovEnd(
  bytes: Uint8Array,
  limit: number,
  start: number,
): number | undefined {
  let offset = start;
  const readable = Math.min(bytes.length, limit);
  while (offset + 8 <= readable) {
    const size = be32(bytes, offset);
    const type = String.fromCodePoint(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    // size 0 runs to end of file and size < 8 is malformed; either way the walk
    // cannot advance, and a loop that cannot advance must not spin.
    if (size < 8) return undefined;
    if (type === "moov") {
      const end = offset + size;
      if (end <= bytes.length) {
        const view = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );
        if (hasChapterTrackRef(bytes, view, offset + 8, end)) return undefined;
      }
      return end;
    }
    offset += size;
  }
  return undefined;
}
