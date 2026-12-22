/**
 * Writing a save into its file (owner decision, 2026-12-22): the file itself is changed,
 * so it keeps its attributes, permissions, dates and links, and the folder is not touched.
 *
 * The write is synchronous. The open descriptor must be the version of the file that the
 * save is for, so a file changed or replaced by another program is not overwritten. What
 * goes beyond the old end is written first: where the disk is full, that fails, and the
 * file gets its old length back. After that a failure, a crash or a power cut can leave
 * the file half written.
 *
 * Where a disk shares the blocks of copies (APFS, Btrfs), writing over them takes space
 * too, and a write can succeed for which there is none. Only a flush tells, but it takes
 * ten times as long as a small save, so it is done where the disk is nearly full.
 */
import { type TagLibError, taglibError } from "../errors/base.ts";
import {
  fileChanged,
  fileError,
  identityUnavailable,
  isFileNotFound,
  noFileSystem,
} from "../errors/file-error.ts";
import { invalidArgument } from "../errors/argument-error.ts";
import { savedButUnusable } from "../errors/save-error.ts";
import {
  type FileIdentity,
  identityFromStat,
  noteUnseenWrite,
  sameFileIdentity,
  sameFileVersion,
  sameMtime,
} from "./file-identity.ts";
import type { TargetRelation } from "./file.ts";
import { joinHostPath, splitHostPath } from "./path.ts";
import { type SyncFile, type SyncFs, syncFs } from "./sync-fs.ts";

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
  /** The bytes of a part, which must not be used after the next read. */
  read(at: number, length: number): Uint8Array;
};

const CHUNK_SIZE = 1024 * 1024;

/** Written ranges this near to each other are written as one. */
const NEAR = 64 * 1024;

/** With less space than this beside a save, the disk is nearly full. */
const SPARE = 64 * 1024 * 1024;

const OPERATION = "write";

/** `content` for a file that has nothing of it. */
export function wholeContent(content: FileContent): FileContent {
  const { size } = content;
  return {
    size,
    ranges: () => [{ at: 0, length: size, source: undefined }],
    read: (at, length) => content.read(at, length),
  };
}

export function bytesContent(bytes: Uint8Array): FileContent {
  return {
    size: bytes.length,
    ranges: () => [{ at: 0, length: bytes.length, source: undefined }],
    read: (at, length) => bytes.subarray(at, at + length),
  };
}

/** Whether the file that `content` is based on, of `size` bytes, holds just that. */
export function isInPlace(content: FileContent, size: number): boolean {
  return (
    content.size === size &&
    content.ranges().every(({ at, source }) => source === at)
  );
}

/** All of `content` in memory. */
export function contentBytes(content: FileContent): Uint8Array {
  const bytes = new Uint8Array(content.size);
  for (const { from, to } of forwards(0, content.size)) {
    bytes.set(content.read(from, to - from), from);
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

const stoppedPartway = (target: string, cause: unknown): TagLibError =>
  taglibError(
    "SAVE_FAILED",
    "Writing the file stopped partway",
    {},
    { operation: OPERATION, path: target, cause },
  );

/** Make `file`, which has `oldSize` bytes and is at `path`, hold `content`. */
function writeInto(
  fs: SyncFs,
  path: string,
  file: SyncFile,
  oldSize: number,
  content: FileContent,
  target: string,
): void {
  const free = fs.freeSpace(path) ?? 0;
  const flush = () => {
    if (free < content.size + SPARE) file.flush();
  };
  const write = ({ from, to }: Span) =>
    file.write(content.read(from, to - from), from);
  const { size } = content;
  try {
    for (const span of forwards(oldSize, size)) write(span);
    if (size > oldSize) flush();
  } catch (error) {
    try {
      file.truncate(oldSize);
    } catch {
      throw stoppedPartway(target, error);
    }
    throw error;
  }
  try {
    const end = Math.min(oldSize, size);
    for (const span of spansInOrder(content.ranges(), end)) write(span);
    if (size < oldSize) file.truncate(size);
    flush();
  } catch (error) {
    throw stoppedPartway(target, error);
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

/** What a save that was called just now must find, by how its target was found to be. */
export function publicationExpectation(
  relation: TargetRelation,
  sourceIdentity: FileIdentity | undefined,
  target: string,
): PublishExpectation {
  if (relation.relation === "same" && sourceIdentity !== undefined) {
    return { kind: "existing", identity: sourceIdentity };
  }
  return captureDestinationExpectation(target);
}

const destinationChanged = (path: string): TagLibError =>
  fileChanged(path, "It changed before the save was finished", OPERATION);

/** The identity of `file` after a write, or undefined where it cannot be told. */
function writtenIdentity(
  file: SyncFile,
  before: FileIdentity,
): FileIdentity | undefined {
  try {
    const now = file.identity();
    if (now === undefined || !sameMtime(before, now)) return now;
    noteUnseenWrite(now);
    return file.identity();
  } catch {
    return undefined;
  }
}

/**
 * Run `write`, which gives the identity that the file had, and close `file`. Gives the
 * identity of the file that was written.
 */
function finish(
  file: SyncFile,
  target: string,
  write: () => FileIdentity,
): FileIdentity {
  let identity: FileIdentity | undefined;
  try {
    identity = writtenIdentity(file, write());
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
    throw stoppedPartway(target, error);
  }
  if (identity === undefined) {
    throw savedButUnusable(
      "the file system does not say which file it is",
      target,
    );
  }
  return identity;
}

function overwrite(
  fs: SyncFs,
  target: string,
  content: FileContent,
  expected: FileIdentity,
): FileIdentity {
  let file: SyncFile;
  try {
    file = fs.open(target);
  } catch (error) {
    throw isFileNotFound(error) ? destinationChanged(target) : error;
  }
  return finish(file, target, () => {
    const opened = file.identity();
    if (opened === undefined) throw identityUnavailable(target, OPERATION);
    if (!sameFileVersion(expected, opened)) throw destinationChanged(target);
    writeInto(fs, target, file, opened.size, content, target);
    return opened;
  });
}

function isAlreadyThere(error: unknown): boolean {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return code === "EEXIST" || name === "AlreadyExists";
}

/** Take away a file that could not be finished, unless another is there by now. */
function removeUnfinished(
  fs: SyncFs,
  path: string,
  made: FileIdentity | undefined,
): void {
  try {
    if (sameFileIdentity(made, identityFromStat(fs.stat(path)))) {
      fs.unlink(path);
    }
  } catch {
    // The error of the write is the one to tell.
  }
}

function create(
  fs: SyncFs,
  target: string,
  resolved: string,
  content: FileContent,
): FileIdentity {
  let file: SyncFile;
  try {
    file = fs.create(resolved);
  } catch (error) {
    throw isAlreadyThere(error) ? destinationChanged(target) : error;
  }
  let made: FileIdentity | undefined;
  try {
    return finish(file, target, () => {
      made = file.identity();
      if (made === undefined) throw identityUnavailable(target, OPERATION);
      try {
        writeInto(fs, resolved, file, 0, content, target);
      } catch (error) {
        // On FAT, a file gets another identity with its first byte.
        made = file.identity();
        throw error;
      }
      return made;
    });
  } catch (error) {
    removeUnfinished(fs, resolved, made);
    throw error;
  }
}

/**
 * Write `content` to `target`, which must still be as `expectation` has it. Gives the
 * identity of the file that was written.
 */
export function commitContent(
  target: string,
  content: FileContent,
  expectation: PublishExpectation,
): FileIdentity {
  const fs = syncFs();
  if (fs === undefined) throw noFileSystem(OPERATION, undefined, target);
  try {
    return expectation.kind === "existing"
      ? overwrite(fs, target, content, expectation.identity)
      : create(fs, target, expectation.resolved, content);
  } catch (error) {
    throw writeError(error, target);
  }
}
