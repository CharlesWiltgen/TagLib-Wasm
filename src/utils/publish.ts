/**
 * Writing a save into its file (owner decision, 2026-12-22): the file itself is changed,
 * so it keeps its attributes, permissions, dates and links, and the folder is not touched.
 *
 * The write is synchronous. The file is opened first, and must be the version that the
 * save is for, so a file changed or replaced by another program is not overwritten. Only
 * then the save is rendered: a file that cannot be written costs no edit.
 *
 * Only what differs from the file is written. What goes beyond the old end comes first:
 * where the disk is full, that fails, and the file gets its old length back. After that a
 * failure, a crash or a power cut can leave the file half written.
 *
 * A write can succeed where the disk never takes the data: over blocks that a copy shares
 * (APFS, Btrfs) on a full disk, or on a network drive. So a save waits until the disk has
 * it all (owner decision, 2026-12-22), also one that finds nothing to write: the file can
 * show what an earlier save wrote and the disk did not take.
 */
import {
  isTagLibError,
  type TagLibError,
  taglibError,
} from "../errors/base.ts";
import {
  fileChanged,
  fileError,
  identityUnavailable,
  isFileNotFound,
  noFileSystem,
} from "../errors/file-error.ts";
import { invalidArgument } from "../errors/argument-error.ts";
import {
  type FileIdentity,
  fileKey,
  identityFromStat,
  noteWrite,
  sameFileIdentity,
  sameFileVersion,
} from "./file-identity.ts";
import { joinHostPath, splitHostPath } from "./path.ts";
import { type SyncFile, type SyncFs, syncFs } from "./sync-fs.ts";
import { disposable, dispose } from "./dispose.ts";

/** A range of the content, and where the file that it is based on has it. */
export type ContentRange = {
  readonly at: number;
  readonly length: number;
  /** Undefined for what that file does not have. */
  readonly source: number | undefined;
};

/** What a save writes. */
export type FileContent = {
  readonly size: number;
  /** All of the content, in order. The ranges of the source are in the same order there. */
  ranges(): readonly ContentRange[];
  /** Holds the memory that it needs, for parts of up to `longest` bytes. */
  reader(longest: number): ContentReader;
  /** Throws where what it was read from has changed meanwhile. */
  verify?(): void;
};

export interface ContentReader extends Disposable {
  /** The bytes of a part, which must not be used after the next read. */
  read(at: number, length: number): Uint8Array;
}

const CHUNK_SIZE = 1024 * 1024;

/** Written ranges this near to each other are written as one. */
const NEAR = 64 * 1024;

const OPERATION = "write";

/** `content` for a file that has nothing of it. */
export function wholeContent(content: FileContent): FileContent {
  const { size } = content;
  return {
    size,
    ranges: () => [{ at: 0, length: size, source: undefined }],
    reader: (longest) => content.reader(longest),
  };
}

export function bytesContent(bytes: Uint8Array): FileContent {
  return {
    size: bytes.length,
    ranges: () => [{ at: 0, length: bytes.length, source: undefined }],
    reader: () =>
      disposable({
        read: (at, length) => bytes.subarray(at, at + length),
        [dispose]: () => undefined,
      }),
  };
}

/** All of `content` in memory. */
export function contentBytes(content: FileContent): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(content.size);
  using reader = content.reader(Math.min(CHUNK_SIZE, content.size));
  for (const { from, to } of forwards(0, content.size)) {
    bytes.set(reader.read(from, to - from), from);
  }
  return bytes;
}

type Span = { readonly from: number; readonly to: number };

function* forwards(from: number, to: number): Generator<Span> {
  for (let at = from; at < to; at += CHUNK_SIZE) {
    yield { from: at, to: Math.min(at + CHUNK_SIZE, to) };
  }
}

function* backwards(from: number, to: number): Generator<Span> {
  for (let at = to; at > from; at -= CHUNK_SIZE) {
    yield { from: Math.max(at - CHUNK_SIZE, from), to: at };
  }
}

/** Where to write what the file does not have, with the little that lies between. */
function writtenSpans(ranges: readonly ContentRange[]): Span[] {
  const spans: Span[] = [];
  let joins = false;
  for (const { at, length, source } of ranges) {
    if (source === undefined) {
      const last = spans.at(-1);
      const near = joins && last !== undefined && at - last.to <= NEAR;
      const from = near ? last.from : at;
      if (near) spans.pop();
      spans.push({ from, to: at + length });
      joins = true;
    } else if (source !== at) {
      // By then, the file no longer has it at its source.
      joins = false;
    }
  }
  return spans;
}

/**
 * The parts to write below `end`, in an order in which none overwrites what a later one
 * is still read from. As the source has its ranges in the order of the content, it is
 * enough to go forwards through those that move down and backwards through those that
 * move up. What the source does not have comes last, for it can lie on any of them.
 */
function* spansInOrder(
  ranges: readonly ContentRange[],
  end: number,
): Generator<Span> {
  const below = (at: number, length: number) => Math.min(at + length, end);
  for (const { at, length, source } of ranges) {
    if (source !== undefined && source > at) {
      yield* forwards(at, below(at, length));
    }
  }
  for (let i = ranges.length - 1; i >= 0; i--) {
    const { at, length, source } = ranges[i];
    if (source !== undefined && source < at) {
      yield* backwards(at, below(at, length));
    }
  }
  for (const { from, to } of writtenSpans(ranges)) {
    yield* forwards(from, Math.min(to, end));
  }
}

/** The parts below `end` that the file has already, where they belong. */
function* spansInPlace(
  ranges: readonly ContentRange[],
  end: number,
): Generator<Span> {
  for (const { at, length, source } of ranges) {
    if (source === at) yield* forwards(at, Math.min(at + length, end));
  }
}

const stoppedPartway = (target: string, cause: unknown): TagLibError =>
  taglibError(
    "SAVE_FAILED",
    "Writing the file stopped partway",
    {},
    { operation: OPERATION, path: target, cause },
  );

/** The part of `data` that `held` does not have at the same place, if any. */
function differingPart(data: Uint8Array, held: Uint8Array): Span | undefined {
  const aligned = data.byteOffset % 4 === 0 ? data : new Uint8Array(data);
  const words = Math.min(data.length, held.length) >> 2;
  const a = new Uint32Array(aligned.buffer, aligned.byteOffset, words);
  const b = new Uint32Array(held.buffer, held.byteOffset, words);
  let from = 0;
  while (from < words && a[from] === b[from]) from++;
  from *= 4;
  while (from < data.length && data[from] === held[from]) from++;
  if (from === data.length) return undefined;
  let to = data.length;
  while (data[to - 1] === held[to - 1]) to--;
  return { from, to };
}

/**
 * The files that the disk did not take in whole. A system can show such a file as it was
 * written and call it clean (Linux), so all of it is written again.
 */
const notOnDisk = new Set<string>();

/** Changes `file` only where that makes a difference. All its changes are one write. */
function changesOf(file: SyncFile, opened: FileIdentity) {
  const key = fileKey(opened);
  const isOnDisk = !notOnDisk.has(key);
  const held = new Uint8Array(Math.min(CHUNK_SIZE, opened.size));
  let state: "as it was" | "longer" | "overwritten" = "as it was";
  const change = (at: number, run: () => void) => {
    if (state === "as it was") noteWrite(opened);
    if (at < opened.size) state = "overwritten";
    else if (state === "as it was") state = "longer";
    run();
  };
  return {
    isOnDisk,
    write(data: Uint8Array, at: number) {
      const part = isOnDisk
        ? differingPart(data, file.read(held.subarray(0, data.length), at))
        : { from: 0, to: data.length };
      if (part === undefined) return;
      const { from, to } = part;
      change(at + from, () => file.write(data.subarray(from, to), at + from));
    },
    truncate: (size: number) => change(size, () => file.truncate(size)),
    flush() {
      try {
        file.flush();
      } catch (error) {
        notOnDisk.add(key);
        throw error;
      }
    },
    /** The disk has the file as it is now. */
    finish() {
      this.flush();
      notOnDisk.delete(key);
    },
    state: () => state,
  };
}

/** Make `file` hold `content`. Any error but `SAVE_FAILED` leaves it with what it held. */
function writeInto(
  file: SyncFile,
  opened: FileIdentity,
  content: FileContent,
  target: string,
): void {
  const changes = changesOf(file, opened);
  const oldSize = opened.size;
  const { size } = content;
  try {
    const ranges = content.ranges();
    using reader = content.reader(Math.min(CHUNK_SIZE, size));
    const write = ({ from, to }: Span) =>
      changes.write(reader.read(from, to - from), from);
    for (const span of forwards(oldSize, size)) write(span);
    if (size > oldSize) changes.flush();
    const end = Math.min(oldSize, size);
    for (const span of spansInOrder(ranges, end)) write(span);
    if (!changes.isOnDisk) {
      for (const span of spansInPlace(ranges, end)) write(span);
    }
    if (size < oldSize) changes.truncate(size);
    content.verify?.();
    changes.finish();
  } catch (error) {
    if (changes.state() === "overwritten") throw stoppedPartway(target, error);
    try {
      if (changes.state() === "longer") file.truncate(oldSize);
    } catch {
      throw stoppedPartway(target, error);
    }
    throw error;
  }
}

/** The state of a file when a save was called, in which the save must find it. */
export type PublishExpectation =
  | {
      readonly kind: "absent";
      /** The path of the file to make, with the links in its folder followed. */
      readonly resolved: string;
    }
  | { readonly kind: "existing"; readonly identity: FileIdentity };

const writeError = (error: unknown, path: string): TagLibError =>
  fileError(error, { operation: OPERATION, path });

function absentExpectation(fs: SyncFs, target: string): PublishExpectation {
  const { parent, leaf } = splitHostPath(target);
  if (leaf === "") {
    throw invalidArgument("path", "The path names a folder, not a file", {
      operation: OPERATION,
      path: target,
    });
  }
  if (isDanglingLink(fs, target)) {
    throw taglibError(
      "FILE_NOT_FOUND",
      "It is a symbolic link to a file that does not exist",
      {},
      { operation: OPERATION, path: target },
    );
  }
  try {
    const folder = fs.realpath(parent === "" ? "." : parent);
    return { kind: "absent", resolved: joinHostPath(folder, leaf) };
  } catch (error) {
    if (isFileNotFound(error)) throw error;
    // Deno can give access to a file and not to its folder.
    return { kind: "absent", resolved: target };
  }
}

/** Whether `path`, at which no file was found, is a link all the same. */
function isDanglingLink(fs: SyncFs, path: string): boolean {
  try {
    return fs.isSymbolicLink(path);
  } catch (error) {
    if (isFileNotFound(error)) return false;
    throw error;
  }
}

/**
 * The state of `target` now. A public operation asks for it at its entry, before its
 * first await.
 */
export function captureDestinationExpectation(
  target: string,
): PublishExpectation {
  const fs = syncFs();
  if (fs === undefined) throw noFileSystem(OPERATION, undefined, target);
  try {
    const identity = existingIdentity(fs, target);
    return identity === undefined
      ? absentExpectation(fs, target)
      : { kind: "existing", identity };
  } catch (error) {
    throw writeError(error, target);
  }
}

function existingIdentity(
  fs: SyncFs,
  target: string,
): FileIdentity | undefined {
  let info;
  try {
    info = fs.stat(target);
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw error;
  }
  const identity = identityFromStat(info);
  if (identity === undefined) throw identityUnavailable(target, OPERATION);
  return identity;
}

/** What a save finds out about its target. */
export type SaveTarget = {
  readonly expectation: PublishExpectation;
  /**
   * Called with the version of the file that the save left, also where it failed. After a
   * save, it is undefined where the system does not say it.
   */
  readonly settled?: (identity: FileIdentity | undefined) => void;
  /** Called when the save left the file half written. */
  readonly spoiled?: () => void;
};

const destinationChanged = (path: string): TagLibError =>
  fileChanged(path, "It changed before the save was finished", OPERATION);

/** The identity of `file`, or undefined where it cannot be told. */
function identityOf(file: SyncFile): FileIdentity | undefined {
  try {
    return file.identity();
  } catch {
    return undefined;
  }
}

/** Run `write`, and close `file`. Gives the identity that it has then, if any. */
function writeAndClose(
  file: SyncFile,
  target: string,
  write: () => void,
): FileIdentity | undefined {
  let identity: FileIdentity | undefined;
  try {
    write();
    identity = identityOf(file);
  } catch (error) {
    try {
      file.close();
    } catch {
      // The first error is the one to tell.
    }
    throw error;
  }
  try {
    file.close();
  } catch (error) {
    // A network drive can send the data only now.
    if (identity !== undefined) notOnDisk.add(fileKey(identity));
    throw stoppedPartway(target, error);
  }
  return identity;
}

function overwrite(
  fs: SyncFs,
  target: string,
  render: () => FileContent,
  expected: FileIdentity,
  { settled, spoiled }: SaveTarget,
): FileIdentity | undefined {
  let file: SyncFile;
  try {
    file = fs.open(target);
  } catch (error) {
    throw isFileNotFound(error) ? destinationChanged(target) : error;
  }
  let left: FileIdentity | undefined;
  try {
    return writeAndClose(file, target, () => {
      const opened = file.identity();
      if (opened === undefined) throw identityUnavailable(target, OPERATION);
      if (!sameFileVersion(expected, opened)) throw destinationChanged(target);
      const content = render();
      try {
        writeInto(file, opened, content, target);
      } finally {
        left = identityOf(file);
      }
    });
  } catch (error) {
    if (left !== undefined) settled?.(left);
    if (isTagLibError(error, "SAVE_FAILED")) spoiled?.();
    throw error;
  }
}

function isAlreadyThere(error: unknown): boolean {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return code === "EEXIST" || name === "AlreadyExists";
}

/** Take away a file that could not be finished, unless `made` tells that it is another. */
function removeUnfinished(
  fs: SyncFs,
  path: string,
  made: FileIdentity | undefined,
): void {
  try {
    const isAnother =
      made !== undefined &&
      !sameFileIdentity(made, identityFromStat(fs.stat(path)));
    if (!isAnother) fs.unlink(path);
  } catch {
    // The error of the write is the one to tell.
  }
}

function create(
  fs: SyncFs,
  target: string,
  resolved: string,
  render: () => FileContent,
): FileIdentity | undefined {
  let file: SyncFile;
  try {
    file = fs.create(resolved);
  } catch (error) {
    throw isAlreadyThere(error) ? destinationChanged(target) : error;
  }
  let made: FileIdentity | undefined;
  try {
    return writeAndClose(file, target, () => {
      made = file.identity();
      if (made === undefined) throw identityUnavailable(target, OPERATION);
      const content = render();
      try {
        writeInto(file, made, content, target);
      } finally {
        // On FAT, a file gets another identity with its first byte.
        made = identityOf(file) ?? made;
      }
    });
  } catch (error) {
    removeUnfinished(fs, resolved, made);
    throw error;
  }
}

/**
 * Write what `render` gives to `target`, which must still be as `expectation` has it.
 * Nothing is rendered for a target that cannot be written.
 */
export function commitContent(
  target: string,
  render: () => FileContent,
  saveTarget: SaveTarget,
): void {
  const { expectation, settled } = saveTarget;
  const fs = syncFs();
  if (fs === undefined) throw noFileSystem(OPERATION, undefined, target);
  let written: FileIdentity | undefined;
  try {
    written =
      expectation.kind === "existing"
        ? overwrite(fs, target, render, expectation.identity, saveTarget)
        : create(fs, target, expectation.resolved, render);
  } catch (error) {
    throw writeError(error, target);
  }
  settled?.(written);
}
