import {
  ERROR_CATALOG,
  type TagLibErrorCategory,
  type TagLibErrorCode,
  type TagLibErrorDetails,
} from "./catalog.ts";

/**
 * List of audio formats supported by TagLib-Wasm.
 *
 * The prose source of truth is the README's "Supported Formats" section; this
 * list carries every `FileType` member except `"unknown"` (src/types/audio-
 * formats.ts), plus the extension aliases files actually carry ("M4A", "MKA")
 * — ASF is the container of the WMA flavour the README names.
 *
 * This is the formats the library can read, not a promise that both backends
 * describe all of them identically. Measured 2026-09-18 (taglib-uat8):
 * `getFormat()` answers every member on both backends, but on Emscripten
 * `audioProperties().containerFormat` / `.codec` still report `"unknown"` for
 * the formats the format sniffer cannot place (APE, DSF, DSDIFF, MPC, SHN,
 * MOD, S3M, IT, XM); their tags and the rest of their properties load.
 */
export const SUPPORTED_FORMATS = [
  "MP3",
  "AAC",
  "MP4",
  "M4A",
  "FLAC",
  "OGG",
  "OPUS",
  "OggFLAC",
  "SPEEX",
  "WAV",
  "AIFF",
  "ASF",
  "APE",
  "DSF",
  "DSDIFF",
  "WV",
  "MPC",
  "TTA",
  "SHN",
  "MOD",
  "S3M",
  "IT",
  "XM",
  "MATROSKA",
  "MKA",
] as const;

/** The message of whatever was thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What an error can carry beside its code. */
interface ErrorFields {
  readonly details?: Readonly<Record<string, unknown>> | undefined;
  /** The error that led to this one. */
  readonly cause?: unknown;
  /** The path of the file: from open() as the caller wrote it, else often the full path. */
  readonly path?: string | undefined;
  /** What was being done. */
  readonly operation?: string | undefined;
}

/** A TagLibError as plain data, for a log or another thread. */
export interface SerializedTagLibError {
  readonly name: "TagLibError";
  readonly code: string;
  readonly category: TagLibErrorCategory;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly path?: string;
  readonly operation?: string;
  readonly stack?: string;
  readonly cause?: unknown;
}

// Each browser bundle has a copy of this class, and so has each realm, so
// `instanceof` cannot tell. The symbol is the same everywhere.
const BRAND = Symbol.for("taglib-wasm.TagLibError");

const NAME = "TagLibError";

/**
 * The one error class of TagLib-Wasm. Use {@link isTagLibError} to recognize one, and
 * `code` or `category` to decide what to do.
 */
export class TagLibError extends Error {
  /** What to do about it, as a group of codes. */
  readonly category: TagLibErrorCategory;
  /** What this code says beside the message; see `TagLibErrorDetails`. */
  readonly details: Readonly<Record<string, unknown>>;
  /** The path of the file: from open() as the caller wrote it, else often the full path. */
  readonly path?: string;
  /** What was being done. */
  readonly operation?: string;

  /** @internal Raise one with taglibError(). */
  constructor(
    /** What happened. */
    readonly code: TagLibErrorCode,
    message: string,
    category: TagLibErrorCategory,
    { details = {}, cause, path, operation }: ErrorFields = {},
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = NAME;
    this.category = category;
    this.details = details;
    if (path !== undefined) this.path = path;
    if (operation !== undefined) this.operation = operation;
    Object.defineProperty(this, BRAND, { value: true });
  }

  /** This error as plain data; {@link TagLibError.from} makes it an error again. */
  toJSON(): SerializedTagLibError {
    return plainError(this, 1);
  }

  /**
   * The error of a value that {@link TagLibError.toJSON} made, such as one that a
   * Worker posted.
   */
  static from(value: unknown): TagLibError {
    if (!isSerialized(value)) {
      throw taglibError(
        "INVALID_ARGUMENT",
        "TagLibError.from() takes what toJSON() gives",
        { argument: "value", received: typeof value },
      );
    }
    const error = new TagLibError(
      value.code as TagLibErrorCode,
      value.message,
      value.category,
      {
        details: value.details,
        cause: revivedCause(value.cause),
        path: value.path,
        operation: value.operation,
      },
    );
    if (value.stack !== undefined) error.stack = value.stack;
    return error;
  }
}

/** An error can lead back to itself, so only so many causes are told. */
const MAX_CAUSES = 5;

/** `depth` counts the errors told so far, with this one. */
function plainError(error: TagLibError, depth: number): SerializedTagLibError {
  const { path, operation, stack, cause } = error;
  return {
    name: NAME,
    code: error.code,
    category: error.category,
    message: error.message,
    details: error.details,
    ...(path !== undefined ? { path } : {}),
    ...(operation !== undefined ? { operation } : {}),
    ...(stack !== undefined ? { stack } : {}),
    ...toldCause(cause, depth),
  };
}

const toldCause = (cause: unknown, depth: number): { cause?: unknown } =>
  cause !== undefined && depth <= MAX_CAUSES
    ? { cause: plainCause(cause, depth + 1) }
    : {};

function plainCause(cause: unknown, depth: number): unknown {
  if (isTagLibError(cause)) return plainError(cause, depth);
  if (!(cause instanceof Error)) {
    // A Wasm exception is no Error, and its tag says what it is.
    return typeof cause === "object" || typeof cause === "function"
      ? Object.prototype.toString.call(cause)
      : cause;
  }
  const { name, message, stack } = cause;
  const { code } = cause as { code?: unknown };
  return {
    name,
    message,
    ...(typeof code === "string" ? { code } : {}),
    ...(stack !== undefined ? { stack } : {}),
    ...toldCause(cause.cause, depth),
  };
}

function revivedCause(cause: unknown): unknown {
  if (isSerialized(cause)) return TagLibError.from(cause);
  if (typeof cause !== "object" || cause === null) return cause;
  const {
    name,
    message,
    code,
    stack,
    cause: inner,
  } = cause as Partial<
    Record<"name" | "message" | "code" | "stack" | "cause", unknown>
  >;
  const error = new Error(
    String(message),
    inner === undefined ? undefined : { cause: revivedCause(inner) },
  );
  if (typeof name === "string") error.name = name;
  if (typeof stack === "string") error.stack = stack;
  return typeof code === "string" ? Object.assign(error, { code }) : error;
}

function isSerialized(value: unknown): value is SerializedTagLibError {
  if (typeof value !== "object" || value === null) return false;
  const { name, code, category, message, details } =
    value as Partial<SerializedTagLibError>;
  return (
    name === NAME &&
    typeof code === "string" &&
    typeof category === "string" &&
    typeof message === "string" &&
    typeof details === "object" &&
    details !== null
  );
}

/** A TagLibError with one of the codes `C`, and so with that code's details. */
export type TagLibErrorOf<C extends TagLibErrorCode> = C extends unknown
  ? TagLibError & {
      readonly code: C;
      readonly details: TagLibErrorDetails[C];
    }
  : never;

/**
 * Whether `error` is an error of TagLib-Wasm, and has one of `codes` if any are given.
 * It also knows an error of another copy of the library, which `instanceof` does not.
 */
export function isTagLibError<C extends TagLibErrorCode = TagLibErrorCode>(
  error: unknown,
  ...codes: C[]
): error is TagLibErrorOf<C> {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { [BRAND]?: unknown })[BRAND] === true &&
    (codes.length === 0 || codes.includes((error as { code: C }).code))
  );
}

/** What taglibError() takes beside the details. */
export type ErrorContext = Omit<ErrorFields, "details">;

/**
 * The error of `code`, with the catalog's words around `reason`, the sentence of the
 * place that raises it. The only way for library code to make one. A `slug` goes in
 * front: the exact cause, for a program that needs it. A `remedy` replaces the
 * catalog's where that one does not help.
 */
export function taglibError<C extends TagLibErrorCode>(
  code: C,
  reason: string,
  details: TagLibErrorDetails[C],
  {
    slug,
    remedy = ERROR_CATALOG[code].remedy,
    ...context
  }: ErrorContext & {
    slug?: string | undefined;
    remedy?: string | undefined;
  } = {},
): TagLibErrorOf<C> {
  const { category, summary } = ERROR_CATALOG[code];
  const start = slug === undefined ? "" : `${slug}: `;
  const where = context.path === undefined ? "." : `. Path: ${context.path}`;
  return new TagLibError(
    code,
    `${start}${summary}: ${reason.replace(/\.$/, "")}. ${remedy}${where}`,
    category,
    { ...context, details },
  ) as TagLibErrorOf<C>;
}

/**
 * `error`, with `path` as the path of the file: open() knows how its caller wrote it,
 * and the places below only an absolute path or none. Others pass unchanged.
 */
export function atPath<E>(error: E, path: string): E {
  if (!isTagLibError(error) || error.path === path) return error;
  const { message, stack } = error;
  const old = error.path === undefined ? "." : `. Path: ${error.path}`;
  if (!message.endsWith(old)) return error;
  const told = `${message.slice(0, -old.length)}. Path: ${path}`;
  return Object.assign(error, {
    path,
    message: told,
    ...(stack === undefined ? {} : { stack: stack.replace(message, told) }),
  });
}

/** The error of a strict write, by the names its caller used. */
export function propertyNotStored(
  keys: readonly string[],
  format: string,
  reasons: readonly string[] = [],
): TagLibError {
  const why = reasons.length > 0 ? `: ${reasons.join(", ")}` : "";
  return taglibError(
    "PROPERTY_NOT_STORED",
    `This ${format} file did not take ${keys.join(", ")}${why}`,
    { keys, format },
  );
}
