/**
 * @fileoverview Shared WASI boundary error-code mapping.
 *
 * The live admission and read/write paths all turn a `tl_*` error code into
 * the same public error class here. Legacy `tl_read_tags` ABI coverage lives
 * in the test helpers, not on the production admission path.
 */

import { WasmMemoryError } from "../wasi-memory.ts";
import {
  FileOperationError,
  InvalidFormatError,
} from "../../errors/classes.ts";

// The C boundary's enum, mirrored (src/capi/core/taglib_core.h:19-27).
const TL_ERROR_INVALID_INPUT = -1;
const TL_ERROR_UNSUPPORTED_FORMAT = -2;
const TL_ERROR_MEMORY_ALLOCATION = -3;
const TL_ERROR_IO_READ = -4;
const TL_ERROR_IO_WRITE = -5;
const TL_ERROR_PARSE_FAILED = -6;

/**
 * The one code→class rule for a failing `tl_*` call, so a consumer's
 * `isInvalidFormatError` branch means the same thing whichever call failed —
 * and the same thing for a path as for a buffer of the same bytes.
 *
 * - `INVALID_INPUT`, `UNSUPPORTED_FORMAT`, `IO_READ` and `PARSE_FAILED` all say
 *   the *input* is not audio the library can open: a zero-length buffer, junk
 *   bytes, a corrupt file, a path that is not there. `IO_READ` reads as "could
 *   not open", and these read paths decide that from the content, never from the
 *   caller's reach — a path outside the WASI preopens fails the same way.
 * - `IO_WRITE` is the file refusing the write, which is a file operation.
 * - `MEMORY_ALLOCATION` is the only genuine memory failure. An unrecognised code
 *   (a module built against a different enum) keeps `WASM_MEMORY` rather than
 *   being folded into a format error.
 *
 * @param where - what the failure was observed on, as the message tail:
 *   `. Path: /x.mp3` or `. Buffer size: 1024 bytes`, empty when the caller has
 *   nothing to add.
 * @param bufferSize - the buffer form's size hint, which `InvalidFormatError`
 *   renders as its own detail.
 */
export function throwForErrorCode(
  errorCode: number,
  operation: string,
  where: string,
  bufferSize?: number,
): never {
  switch (errorCode) {
    case TL_ERROR_INVALID_INPUT:
    case TL_ERROR_UNSUPPORTED_FORMAT:
    case TL_ERROR_IO_READ:
    case TL_ERROR_PARSE_FAILED:
      throw new InvalidFormatError(
        `File may be corrupted or in an unsupported format${where}`,
        bufferSize,
      );
    case TL_ERROR_IO_WRITE:
      throw new FileOperationError("write", `Failed to write tags${where}`);
    default:
      throw new WasmMemoryError(
        `error code ${errorCode}${where}`,
        operation,
        errorCode,
      );
  }
}
