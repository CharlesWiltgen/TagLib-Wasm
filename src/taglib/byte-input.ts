import { invalidArgument } from "../errors/argument-error.ts";

/**
 * The bytes a caller gives for `label`. Neither backend can tell other data from none: it
 * would replace what the file holds with nothing. A Uint8Array of another realm is one,
 * and passes as one of this realm.
 */
export function givenBytes(value: unknown, label: string): Uint8Array {
  if (value instanceof Uint8Array) return value;
  const type = Object.prototype.toString.call(value).slice(8, -1);
  if (type === "Uint8Array" && ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw invalidArgument(label, `The ${label} is a Uint8Array: got ${type}`, {
    operation: "write",
  });
}
