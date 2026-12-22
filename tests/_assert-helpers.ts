import { expect } from "vite-plus/test";
import {
  isTagLibError,
  type TagLibError,
  type TagLibErrorCode,
} from "../src/errors.ts";

/**
 * `@std/assert`'s `assertExists` is declared `asserts actual is NonNullable<T>`:
 * besides throwing on null/undefined it NARROWS the type of the argument.
 * Vitest's `expect(x).not.toBeNull()` / `.toBeDefined()` assert the same two
 * things but cannot narrow, so call sites that use the value afterwards (as a
 * `Uint8Array`, an atom record, a tag array) fail to type-check. This keeps the
 * assertion strength and the narrowing.
 */
export function expectDefined<T>(
  value: T,
  message?: string,
): asserts value is NonNullable<T> {
  expect(value, message).not.toBeNull();
  expect(value, message).toBeDefined();
}

/** What a test expects to be thrown: a class, or the code of a TagLibError. */
type Expected<E extends Error> =
  | (new (...args: never[]) => E)
  | TagLibErrorCode;

function expectError<E extends Error>(
  thrown: unknown,
  expected: Expected<E>,
  messageIncludes: string | undefined,
): E {
  const matches =
    typeof expected === "string"
      ? isTagLibError(thrown, expected)
      : thrown instanceof expected;
  if (!matches) {
    const name = typeof expected === "string" ? expected : expected.name;
    throw new Error(`expected ${name}, but got ${String(thrown)}`);
  }
  if (messageIncludes !== undefined) {
    expect((thrown as Error).message).toContain(messageIncludes);
  }
  return thrown as E;
}

/**
 * `@std/assert`'s `assertThrows(fn, ErrorClass, msgIncludes, msg)` asserts BOTH the
 * class and a message substring, and RETURNS the error. Vitest splits those:
 * `toThrow(Class)` checks only `instanceof`, `toThrow(string)` only the message, and
 * both return `void`. This preserves the original contract (~76 call sites), and takes
 * the code of a TagLibError in place of a class.
 */
export function expectThrows<E extends Error = TagLibError>(
  fn: () => unknown,
  expected: Expected<E>,
  messageIncludes?: string,
): E {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  return expectError(thrown, expected, messageIncludes);
}

export async function expectRejects<E extends Error = TagLibError>(
  promise: Promise<unknown> | (() => Promise<unknown>),
  expected: Expected<E>,
  messageIncludes?: string,
): Promise<E> {
  let thrown: unknown;
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    thrown = error;
  }
  return expectError(thrown, expected, messageIncludes);
}

/** For `toThrow()`: a TagLibError with this code. */
export function withCode(code: TagLibErrorCode): unknown {
  return expect.objectContaining({ name: "TagLibError", code });
}

/** The processor time of this thread in ms, in which other processes do not count. */
export function cpuTime(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}
