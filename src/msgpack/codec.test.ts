import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { isTagLibError } from "../errors.ts";
import { decodeMessagePack } from "./decoder.ts";
import { encodeMessagePack } from "./encoder.ts";

const codeOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return isTagLibError(error) ? error.code : String(error);
  }
  return "no error";
};

describe("the MessagePack codec", () => {
  it("gives every value back as it was", async () => {
    // Long texts take another path in the package, which dropped a BOM.
    const text = fc.oneof(
      fc.string({ unit: "grapheme" }),
      fc.string({ minLength: 200, maxLength: 400 }).map((s) => `\uFEFF${s}`),
    );
    const value = fc.letrec((tie) => ({
      value: fc.oneof(
        { depthSize: "small" },
        text,
        fc.integer(),
        // MessagePack has no -0 of an integer.
        fc.double({ noNaN: true }).map((n) => n + 0),
        fc.boolean(),
        fc.constant(null),
        fc.uint8Array({ maxLength: 300 }),
        fc.array(tie("value"), { maxLength: 5 }),
        fc
          .array(fc.tuple(fc.string({ minLength: 1 }), tie("value")), {
            maxLength: 5,
          })
          .map((entries) =>
            Object.fromEntries(entries.filter(([key]) => key !== "__proto__")),
          ),
      ),
    })).value;
    await fc.assert(
      fc.property(value, (given) => {
        expect(decodeMessagePack(encodeMessagePack(given))).toEqual(given);
      }),
      { numRuns: 1000 }, // Every edit and every read on WASI goes through it.
    );
  });

  it("leaves an undefined field out and keeps an empty one", () => {
    expect(
      decodeMessagePack(encodeMessagePack({ a: undefined, b: "", c: [] })),
    ).toStrictEqual({ b: "", c: [] });
  });

  it("refuses a value that MessagePack does not have", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(
      [circular, { a: () => 1 }, { a: Symbol("x") }].map((given) =>
        codeOf(() => encodeMessagePack(given)),
      ),
    ).toStrictEqual(Array(3).fill("INVALID_ARGUMENT"));
  });

  it("refuses bytes that are cut off or claim more than there are", () => {
    const whole = encodeMessagePack({ title: "Song", list: [1, 2, 3] });
    const cut = Array.from({ length: whole.length }, (_, size) =>
      codeOf(() => decodeMessagePack(whole.subarray(0, size))),
    );
    const claims = [
      [0xdd, 0xff, 0xff, 0xff, 0xff], // array 32
      [0xdf, 0xff, 0xff, 0xff, 0xff], // map 32
      [0xdb, 0xff, 0xff, 0xff, 0xff], // text 32
    ].map((bytes) => codeOf(() => decodeMessagePack(new Uint8Array(bytes))));
    expect(new Set([...cut, ...claims])).toStrictEqual(new Set(["INTERNAL"]));
  });
});
