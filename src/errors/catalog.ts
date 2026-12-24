/**
 * The error codes: what each means, and what to do about it (ADR-011).
 *
 * The one owner of a code's category and words. A place that raises an error names the
 * code and says why; taglibError() (base.ts) adds the rest. A published code never
 * changes its meaning.
 */

/** What to do about an error, as a group of codes. */
export type TagLibErrorCategory =
  /** Skip or report this file. */
  | "input"
  /** Check the path or the permissions; reopen after another program's change. */
  | "file"
  /** The save was not completed; the code says whether anything was written. */
  | "save"
  /** Reopen the file. */
  | "handle"
  /** The calling code is wrong. */
  | "argument"
  /** This environment cannot do it. */
  | "runtime"
  /** A defect in TagLib-Wasm: please report it. */
  | "internal";

type NoDetails = Readonly<Record<never, never>>;

/** What each code carries in `details`. */
export interface TagLibErrorDetails {
  /** Not audio that TagLib can read, or damaged. */
  INVALID_FORMAT: {
    /** The size of the audio that was given, in bytes, where it is known. */
    readonly bufferSize?: number;
  };
  /** The content fits several formats: give the file a name or a format. */
  AMBIGUOUS_FORMAT: NoDetails;
  /**
   * The file did not take these properties: no tag of it can store them, or, in a write
   * of tags, the message says what is wrong with the name. A write says so with `strict` only;
   * `stripId3Tags()` always, for a value that nothing else would hold.
   */
  PROPERTY_NOT_STORED: {
    /** The keys, as the caller wrote them. */
    readonly keys: readonly string[];
    readonly format: string;
  };
  /** The operation needs a file of another format. */
  UNSUPPORTED_OPERATION: {
    readonly format: string;
    readonly supportedFormats: readonly string[];
  };
  FILE_NOT_FOUND: NoDetails;
  /** Also a missing `--allow-read` or `--allow-write` of Deno. */
  PERMISSION_DENIED: NoDetails;
  /** The path is outside the folders that the WASI backend was given. */
  PATH_OUTSIDE_SANDBOX: NoDetails;
  /** The file on disk is not the version that was opened; nothing was written. */
  FILE_CHANGED: NoDetails;
  /** Any other failure to read or write; `cause` has the error of the system. */
  IO_FAILED: NoDetails;
  /** Nothing was written, and the open file is still usable. */
  SAVE_REFUSED: {
    readonly reason: SaveRefusal;
  };
  /** Part of the file may have been written, and the open file is not usable. */
  SAVE_FAILED: NoDetails;
  /** The caller disposed of the file. */
  HANDLE_DISPOSED: NoDetails;
  /** An earlier edit or save broke off, or this one wrote the file but could not keep it open. */
  HANDLE_INVALIDATED: NoDetails;
  INVALID_ARGUMENT: {
    /** The name of the argument, option or field. */
    readonly argument: string;
    /** What was given, as text. */
    readonly received?: string;
  };
  /** The Wasm module could not be loaded or started. */
  INITIALIZATION: NoDetails;
  /** The environment lacks something that the operation needs. */
  ENVIRONMENT: NoDetails;
  OUT_OF_MEMORY: NoDetails;
  /** A defect in TagLib-Wasm; `cause` has the original error. */
  INTERNAL: NoDetails;
}

/** Why a save was refused before it wrote anything. */
export type SaveRefusal =
  /** The file was opened in part; use `saveToFile()`. */
  | "partial-load"
  /** The file was opened from data or a name, so there is no path to save to. */
  | "no-path"
  /** A `saveToFile()` of this file is not finished. */
  | "save-in-progress"
  /** A save would lose or damage something, or the new content cannot be made. */
  | "unsafe-content";

/** The codes of the errors: what happened, named for what to do about it. */
export type TagLibErrorCode = keyof TagLibErrorDetails;

interface CatalogEntry {
  readonly category: TagLibErrorCategory;
  readonly summary: string;
  readonly remedy: string;
}

export const ERROR_CATALOG: Readonly<Record<TagLibErrorCode, CatalogEntry>> = {
  INVALID_FORMAT: {
    category: "input",
    summary: "Not an audio file that TagLib can read",
    remedy: "Skip the file, or replace it if it is damaged",
  },
  AMBIGUOUS_FORMAT: {
    category: "input",
    summary: "The content fits several audio formats",
    remedy: "Open it by path, or as { name, data } with its file name",
  },
  PROPERTY_NOT_STORED: {
    category: "input",
    summary: "Not every property can be stored",
    remedy:
      "Leave the listed keys out, or store their values under other names",
  },
  UNSUPPORTED_OPERATION: {
    category: "input",
    summary: "The format of the file does not support this",
    remedy: "Check getFormat() first",
  },
  FILE_NOT_FOUND: {
    category: "file",
    summary: "The file does not exist",
    remedy: "Check the path",
  },
  PERMISSION_DENIED: {
    category: "file",
    summary: "Access to the file is not allowed",
    remedy: "Check the permissions of the file and of the program",
  },
  PATH_OUTSIDE_SANDBOX: {
    category: "file",
    summary: "The path is outside the folders that the WASI backend can reach",
    remedy: "Open the file as data, or give the backend its folder",
  },
  FILE_CHANGED: {
    category: "file",
    summary: "The file on disk changed",
    remedy: "Nothing was written; reopen the file and try again",
  },
  IO_FAILED: {
    category: "file",
    summary: "The file could not be read or written",
    remedy: "See the cause for the error of the system",
  },
  SAVE_REFUSED: {
    category: "save",
    summary: "The save was refused",
    remedy: "Nothing was written, and the file is still open",
  },
  SAVE_FAILED: {
    category: "save",
    summary: "The save failed",
    remedy: "Check the file, and reopen it before another edit",
  },
  HANDLE_DISPOSED: {
    category: "handle",
    summary: "The file was disposed of",
    remedy: "Open the file again",
  },
  HANDLE_INVALIDATED: {
    category: "handle",
    summary: "The file handle is no longer valid",
    remedy: "Reopen the file",
  },
  INVALID_ARGUMENT: {
    category: "argument",
    summary: "Invalid argument",
    remedy: "Correct the call",
  },
  INITIALIZATION: {
    category: "runtime",
    summary: "The TagLib Wasm module could not be started",
    remedy:
      "Check that the Wasm file can be loaded, and that it is from the same build of the package as the JavaScript",
  },
  ENVIRONMENT: {
    category: "runtime",
    summary: "This environment does not support the operation",
    remedy: "Use another environment, or give the audio as data",
  },
  OUT_OF_MEMORY: {
    category: "runtime",
    summary: "Out of memory",
    remedy:
      "Dispose of files that are no longer needed, or open the file in part",
  },
  INTERNAL: {
    category: "internal",
    summary: "Unexpected failure in TagLib-Wasm",
    remedy: "Please report it with the cause",
  },
};
