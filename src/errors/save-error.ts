import type { SaveRefusal } from "./catalog.ts";
import { taglibError, type TagLibError } from "./base.ts";

const context = (path: string | undefined) => ({ operation: "save", path });

/** The error of a save that wrote nothing and left the open file as it was. */
export function saveRefused(
  reason: SaveRefusal,
  message: string,
  path?: string,
  cause?: unknown,
  slug?: string,
): TagLibError {
  return taglibError(
    "SAVE_REFUSED",
    message,
    { reason },
    { ...context(path), cause, slug },
  );
}

/**
 * The error of a file that was saved, but cannot be used further: what the open file
 * shows may no longer be what the file on disk holds.
 */
export function savedButUnusable(
  message: string,
  path: string,
  cause?: unknown,
): TagLibError {
  return taglibError(
    "HANDLE_INVALIDATED",
    `The file was saved, but ${message}`,
    {},
    { ...context(path), cause },
  );
}
