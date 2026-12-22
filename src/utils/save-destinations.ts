/**
 * The files one queue of saves goes to: the saves of one handle, or of one
 * batch. Each save notes the state of its file when it is called. Where an
 * earlier save of the same queue commits to that file after this, the later one
 * expects what that save left, so all of them apply in order. A change by
 * anybody else still makes the save fail.
 */
import { type FileIdentity, fileKey } from "./file-identity.ts";
import type { PublishExpectation } from "./publish.ts";

/** A save's file, as noted when the save was called. */
export type SaveDestination = {
  /** The same for every name of one file. */
  readonly key: string;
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
      key,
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
