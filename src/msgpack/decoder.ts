import { errorMessage } from "../errors/classes.ts";
import { taglibError } from "../errors/base.ts";
import { decodeMessagePackBytes } from "./transport-decoder.ts";

/** What the C++ code encoded in `bytes`. */
export function decodeMessagePack<T = unknown>(bytes: Uint8Array): T {
  // Each entry and each byte of a text takes at least one byte, so a header that
  // claims more than there are is malformed.
  const limit = Math.max(1, bytes.length);
  try {
    return decodeMessagePackBytes(bytes, {
      useBigInt64: false,
      maxStrLength: limit,
      maxBinLength: limit,
      maxArrayLength: limit,
      maxMapLength: limit,
      maxExtLength: limit,
    }) as T;
  } catch (error) {
    throw taglibError(
      "INTERNAL",
      `The answer of the C++ code cannot be read, ${errorMessage(error)}`,
      {},
      { cause: error },
    );
  }
}
