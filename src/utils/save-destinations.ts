/**
 * The files one queue of saves goes to: the saves of one handle, or of one
 * batch. Each save notes the state of its file when it is called. Where an
 * earlier save of the same queue commits to that file after this, the later one
 * expects what that save left, so all of them apply in order. A change by
 * anybody else still makes the save fail.
 */
import type { FileIdentity } from "./file-identity.ts";
import type { PublishExpectation } from "./publish.ts";

/** One save's file, as noted when the save was called. */
export type SaveDestination = {
  /** The same for every name of one file; `undefined` where it is not known. */
  readonly key: string | undefined;
  /** What the file must still be when this save commits. */
  expectation(): PublishExpectation;
  /**
   * Records what this save left. Called right after the write, before anything else
   * can run: a save noted later must not take this one for a later one.
   */
  committed(identity: FileIdentity): void;
};

/**
 * A file with hard links is written in place, so all its names share the inode.
 * Any other is replaced, which changes the inode: there the path names it.
 */
function destinationKey(captured: PublishExpectation): string | undefined {
  if (captured.kind === "existing" && captured.identity.nlink > 1) {
    return `inode:${captured.identity.dev}:${captured.identity.ino}`;
  }
  return captured.resolved === undefined
    ? undefined
    : `path:${captured.resolved}`;
}

/** Starts a queue. Returns the function that notes the file of its next save. */
export function createSaveDestinations(): (
  captured: PublishExpectation,
) => SaveDestination {
  const left = new Map<string, FileIdentity>();
  return (captured) => {
    const key = destinationKey(captured);
    const own = () => (key === undefined ? undefined : left.get(key));
    const known = own();
    return {
      key,
      expectation() {
        const identity = own();
        return identity === undefined || identity === known
          ? captured
          : { ...captured, kind: "existing", identity, nlink: identity.nlink };
      },
      committed(identity) {
        if (key !== undefined) left.set(key, identity);
      },
    };
  };
}
