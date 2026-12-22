/**
 * The files one queue of saves goes to: the saves of one handle, or the edits of whole
 * files. Each save notes the state of its file when it is called. Where an
 * earlier save of the same queue commits to that file after this, the later one
 * expects what that save left, so all of them apply in order. A change by
 * anybody else still makes the save fail.
 */
import { type FileIdentity, fileKey } from "./file-identity.ts";
import {
  captureDestinationExpectation,
  type PublishExpectation,
} from "./publish.ts";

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

/**
 * An edit of whole files: open, change and save. Its place in the queue is taken when it is
 * noted, so later edits of its files wait until it has run or was disposed of.
 */
export type FileEdit = Disposable & {
  readonly destinations: readonly SaveDestination[];
  /** Runs `edit` once the edits of these files that were noted before have ended. */
  readonly inTurn: <T>(edit: () => Promise<T>) => Promise<T>;
};

/** The edits of one file, from the first that is noted until the last has ended. */
type Line = {
  open: number;
  last: Promise<void>;
  readonly destinationOf: ReturnType<typeof createSaveDestinations>;
};

/** Starts a queue of edits. Returns the function that notes the files of its next one. */
export function createEditQueue(
  lines = new Map<string, Line>(),
): (...captured: readonly PublishExpectation[]) => FileEdit {
  const lineOf = (key: string) => {
    const line = lines.get(key) ?? {
      open: 0,
      last: Promise.resolve(),
      destinationOf: createSaveDestinations(),
    };
    lines.set(key, line);
    return line;
  };
  return (...captured) => {
    const keys = [...new Set(captured.map(destinationKey))];
    const before = keys.map((key) => lineOf(key).last);
    let release = () => {};
    const ended = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (const key of keys) {
      const line = lineOf(key);
      line.last = ended;
      line.open++;
    }
    let isOpen = true;
    const end = () => {
      if (!isOpen) return;
      isOpen = false;
      for (const key of keys) {
        const line = lineOf(key);
        line.open--;
        if (line.open === 0) lines.delete(key);
      }
      release();
    };
    return {
      destinations: captured.map((file) =>
        lineOf(destinationKey(file)).destinationOf(file),
      ),
      async inTurn(edit) {
        try {
          await Promise.all(before);
          return await edit();
        } finally {
          end();
        }
      },
      [Symbol.dispose]: end,
    };
  };
}

/**
 * Notes the files of an edit that runs no code of the caller. All of those take turns. One
 * that does must stay out: if that code edited the same file, it would wait for itself.
 */
export const noteEdit = createEditQueue();

/**
 * Runs `edit` after the edits of the files at `paths` that were asked for before. Call it
 * before the first await. `edit` may read some of the files and write others.
 */
export async function editInTurn<const P extends readonly string[], T>(
  paths: P,
  edit: (...destinations: { [K in keyof P]: SaveDestination }) => Promise<T>,
): Promise<T> {
  using noted = noteEdit(...paths.map(captureDestinationExpectation));
  return await noted.inTurn(() =>
    edit(...(noted.destinations as { [K in keyof P]: SaveDestination })),
  );
}
