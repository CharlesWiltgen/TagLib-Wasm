import { type ErrorContext, isTagLibError, taglibError } from "./base.ts";
import type { TagLibError } from "./base.ts";

/** By the `code` of Node.js and Bun, and by the `name` of Deno and the browsers. */
const SYSTEM_ERRORS: Readonly<
  Record<string, "FILE_NOT_FOUND" | "PERMISSION_DENIED">
> = {
  ENOENT: "FILE_NOT_FOUND",
  NotFound: "FILE_NOT_FOUND",
  NotFoundError: "FILE_NOT_FOUND",
  EACCES: "PERMISSION_DENIED",
  EPERM: "PERMISSION_DENIED",
  PermissionDenied: "PERMISSION_DENIED",
  NotCapable: "PERMISSION_DENIED",
  NotAllowedError: "PERMISSION_DENIED",
};

function codeOf(
  error: unknown,
): "FILE_NOT_FOUND" | "PERMISSION_DENIED" | "IO_FAILED" {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return (
    SYSTEM_ERRORS[String(code)] ?? SYSTEM_ERRORS[String(name)] ?? "IO_FAILED"
  );
}

/** Whether the system says that a file is not there. */
export function isFileNotFound(error: unknown): boolean {
  return codeOf(error) === "FILE_NOT_FOUND";
}

/**
 * The public error of an `error` of the system about a file, which becomes its cause.
 * An error of our own passes unchanged.
 */
export function fileError(
  error: unknown,
  context: Omit<ErrorContext, "cause">,
): TagLibError {
  if (isTagLibError(error)) return error;
  const reason = error instanceof Error ? error.message : String(error);
  return taglibError(codeOf(error), reason, {}, { ...context, cause: error });
}
