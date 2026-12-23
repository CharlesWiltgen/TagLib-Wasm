import { type ErrorContext, isTagLibError, taglibError } from "./base.ts";
import type { TagLibError } from "./base.ts";

function wrapped(
  code: "INITIALIZATION" | "INTERNAL",
  cause: unknown,
  operation: string | undefined,
): TagLibError {
  if (isTagLibError(cause)) return cause;
  const reason = cause instanceof Error ? cause.message : String(cause);
  return taglibError(code, reason, {}, { operation, cause });
}

/**
 * The error of what no place of ours raised, such as a trap of the Wasm module. An error
 * of our own passes unchanged.
 */
export const unexpectedError = (
  cause: unknown,
  operation?: ErrorContext["operation"],
): TagLibError => wrapped("INTERNAL", cause, operation);

/** The error of a Wasm module that did not start. One of our own passes unchanged. */
export const startupError = (cause: unknown): TagLibError =>
  wrapped("INITIALIZATION", cause, "initialize");
