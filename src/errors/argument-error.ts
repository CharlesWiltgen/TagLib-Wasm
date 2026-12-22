import { type ErrorContext, taglibError, type TagLibError } from "./base.ts";

/** The error of a call with a wrong `argument`: an argument, an option or a field. */
export function invalidArgument(
  argument: string,
  reason: string,
  context: ErrorContext = {},
): TagLibError {
  return taglibError("INVALID_ARGUMENT", reason, { argument }, context);
}

/** The error of an `operation` that files of this `format` do not have. */
export function unsupportedOperation(
  operation: string,
  format: string,
  supportedFormats: readonly string[],
): TagLibError {
  return taglibError(
    "UNSUPPORTED_OPERATION",
    `This is a file of the format ${format}, and ${operation} needs one of ${supportedFormats.join(", ")}`,
    { format, supportedFormats },
    { operation },
  );
}
