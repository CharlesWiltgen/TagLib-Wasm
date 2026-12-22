import { encode } from "@msgpack/msgpack";
import { errorMessage } from "../errors/classes.ts";
import { taglibError } from "../errors/base.ts";

/** `value` as MessagePack for the C++ code; an undefined field is left out. */
export function encodeMessagePack(value: unknown): Uint8Array {
  try {
    return encode(value, { ignoreUndefined: true, maxDepth: 32 });
  } catch (error) {
    throw taglibError(
      "INVALID_ARGUMENT",
      `It cannot be passed to TagLib, ${errorMessage(error)}`,
      { argument: "value" },
      { cause: error },
    );
  }
}
