/**
 * The files one queue of saves goes to: the saves of one handle, or the edits of whole
 * files. Each save notes the state of its file when it is called. Where an
 * earlier save of the same queue commits to that file after this, the later one
 * expects what that save left, so all of them apply in order. A change by
 * anybody else still makes the save fail.
 */
import { type FileIdentity, fileKey } from "./file-identity.ts";
import type { PublishExpectation } from "./publish.ts";

/** A save's file, as noted when the save was called. */
export type SaveDestination = {
  /** What the file must still be when this save commits. */
  expectation(): PublishExpectation;
  /**
   * Records what this save left, also one that failed. Called right after the write, before
   * anything else can run: a save noted later must not take this one for a later one.
   */
  committed(identity: FileIdentity): void;
};

/** A save writes into the file, so the file stays the same one under all its names. */
const inodeKey = (identity: FileIdentity) => `inode:${fileKey(identity)}`;

/** The same for every name of one file. */
const destinationKey = (captured: PublishExpectation) =>
  captured.kind === "existing"
    ? inodeKey(captured.identity)
    : `path:${captured.resolved}`;

/** Starts a queue. Returns the function that notes the file of its next save. */
export function createSaveDestinations(): (
  captured: PublishExpectation,
) => SaveDestination {
  const left = new Map<string, FileIdentity>();
  return (captured) => {
    const key = destinationKey(captured);
    const known = left.get(key);
    return {
      expectation() {
        const identity = left.get(key);
        return identity === undefined || identity === known
          ? captured
          : { kind: "existing", identity };
      },
      committed(identity) {
        left.set(key, identity);
        // A save noted from now on finds the file that this one made.
        left.set(inodeKey(identity), identity);
      },
    };
  };
}

/** Notes the file of a save that belongs to no queue. */
export const noteDestination = (captured: PublishExpectation) =>
  createSaveDestinations()(captured);

/** An edit of a whole file: open, change and save. Dispose of one that never gets its turn. */
export type FileEdit = Disposable & {
  readonly destination: SaveDestination;
  /** Runs `edit` once the edits of this file that were started before have ended. */
  readonly inTurn: <T>(edit: () => Promise<T>) => Promise<T>;
};

/** The edits of one file, from the first that is noted until the last has ended. */
type Line = {
  open: number;
  last: Promise<unknown>;
  readonly destinationOf: ReturnType<typeof createSaveDestinations>;
};

/** Starts a queue of edits. Returns the function that notes the file of its next one. */
export function createEditQueue(
  lines = new Map<string, Line>(),
): (captured: PublishExpectation) => FileEdit {
  return (captured) => {
    const key = destinationKey(captured);
    const line = lines.get(key) ?? {
      open: 0,
      last: Promise.resolve(),
      destinationOf: createSaveDestinations(),
    };
    lines.set(key, line);
    line.open++;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      line.open--;
      if (line.open === 0) lines.delete(key);
    };
    return {
      destination: line.destinationOf(captured),
      async inTurn(edit) {
        const current = line.last.then(edit, edit);
        line.last = current;
        try {
          return await current;
        } finally {
          end();
        }
      },
      [Symbol.dispose]: end,
    };
  };
}

/**
 * Notes the file of an edit that runs no code of the caller. All of those take turns. One
 * that does must stay out: if that code edited the same file, it would wait for itself.
 */
export const noteEdit = createEditQueue();
