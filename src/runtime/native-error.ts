/**
 * The public error of each code that the C++ code gives (ADR-011).
 */

import {
  type ErrorContext,
  type TagLibError,
  taglibError,
} from "../errors/base.ts";

/** What the call knows of its input beside the native code. */
export interface NativeCall extends Pick<ErrorContext, "operation" | "cause"> {
  /** The size of the audio that was given. */
  readonly bufferSize?: number | undefined;
  /** Whether the audio came without a file name, which can help to tell its format. */
  readonly isUnnamed?: boolean;
  /** The argument whose value the C++ code may refuse. */
  readonly argument?: string;
}

/** What the C++ code says beside the code, or "". */
type Raise = (message: string, call: NativeCall) => TagLibError;

/** TL_ERROR_DEAD_HANDLE */
export const DEAD_HANDLE = -10;

/** By tl_error_code (src/capi/core/taglib_core.h); tests/native-error.test.ts compares. */
export const NATIVE_ERRORS: Readonly<Record<number, Raise>> = {
  // TL_ERROR_NOT_AUDIO
  [-2]: (_, { bufferSize, isUnnamed = false, ...context }) =>
    taglibError(
      "INVALID_FORMAT",
      bufferSize === 0
        ? "It is empty"
        : bufferSize === undefined
          ? "Its content fits no format, or is damaged"
          : isUnnamed
            ? `Its ${bufferSize} bytes do not show which format they are. If you know the file's name, pass { name, data }`
            : `Its ${bufferSize} bytes fit no format, or are damaged`,
      bufferSize === undefined ? {} : { bufferSize },
      context,
    ),
  // TL_ERROR_OUT_OF_MEMORY
  [-3]: (_, context) =>
    taglibError(
      "OUT_OF_MEMORY",
      "The Wasm module could not get more memory",
      {},
      context,
    ),
  // TL_ERROR_READ_FAILED
  [-4]: (_, context) =>
    taglibError("IO_FAILED", "Reading the file failed", {}, context),
  // TL_ERROR_SAVE_FAILED
  [-5]: (_, context) =>
    taglibError("SAVE_FAILED", "TagLib could not write the file", {}, context),
  // TL_ERROR_WRONG_FORMAT: the public methods check the format first.
  [-6]: (_, context) =>
    taglibError(
      "INTERNAL",
      "A method called the C++ code for a format without this data",
      {},
      context,
    ),
  // TL_ERROR_INVALID_VALUE
  [-7]: (_, { argument = "value", ...context }) =>
    taglibError(
      "INVALID_ARGUMENT",
      `The file cannot take the given ${argument}`,
      { argument },
      context,
    ),
  // TL_ERROR_AMBIGUOUS_FORMAT: the message names the formats.
  [-8]: (message, context) =>
    taglibError("AMBIGUOUS_FORMAT", message, {}, context),
  // TL_ERROR_SAVE_REFUSED: the message is a slug and what a save would lose.
  [-9]: (message, context) => {
    const [, slug, reason = message] =
      /^([a-z0-9-]+): (.*)$/s.exec(message) ?? [];
    return taglibError(
      "SAVE_REFUSED",
      reason,
      { reason: "unsafe-content" },
      { ...context, slug },
    );
  },
  [DEAD_HANDLE]: (_, context) =>
    taglibError(
      "HANDLE_INVALIDATED",
      "An earlier edit or save failed",
      {},
      context,
    ),
};

/**
 * Whether an edit that failed with `error` may be half done. A refusal comes before the
 * first change; what else fails, as where the memory runs out, can come at any point.
 */
export function mayBeHalfDone(error: TagLibError): boolean {
  return !["argument", "input", "handle"].includes(error.category);
}

/** The public error of a failed native call; `message` is what the C++ code says. */
export function nativeError(
  code: number,
  message: string,
  call: NativeCall = {},
): TagLibError {
  const raise = NATIVE_ERRORS[code];
  if (raise !== undefined) return raise(message, call);
  const { operation, cause } = call;
  return taglibError(
    "INTERNAL",
    `The C++ code failed with code ${code}${message === "" ? "" : `, ${message}`}`,
    {},
    { operation, cause },
  );
}
