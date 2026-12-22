import {
  atPath,
  type ErrorContext,
  isTagLibError,
  taglibError,
} from "./base.ts";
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
 * An error of our own passes, and gets the path if it has none: the C++ code knows none.
 */
export function fileError(
  error: unknown,
  context: Omit<ErrorContext, "cause">,
): TagLibError {
  if (isTagLibError(error)) {
    const { path } = context;
    return path === undefined || error.path !== undefined
      ? error
      : atPath(error, path);
  }
  const reason = error instanceof Error ? error.message : String(error);
  return taglibError(codeOf(error), reason, {}, { ...context, cause: error });
}

/** The error of a file that another program changed, or put another in the place of. */
export function fileChanged(
  path: string,
  reason: string,
  operation: string,
): TagLibError {
  return taglibError("FILE_CHANGED", reason, {}, { path, operation });
}

/** The error of a file that another program changed while it was opened. */
export const changedWhileRead = (path: string): TagLibError =>
  fileChanged(path, "It changed while it was being read", "open");

/**
 * The error of a file whose identity the file system does not give. Without it, a
 * change by another program would go unnoticed and a save could overwrite it.
 */
export function identityUnavailable(
  path: string,
  operation: string,
): TagLibError {
  return taglibError(
    "ENVIRONMENT",
    "The file system does not say which file this is, so a change by another program could go unnoticed",
    {},
    { path, operation },
  );
}

/** The error of an `operation` on files in an environment that has no files. */
export function noFileSystem(
  operation: string,
  reason = "It has no access to files",
  path?: string,
): TagLibError {
  return taglibError("ENVIRONMENT", reason, {}, { operation, path });
}
