/**
 * @fileoverview The error model of ADR-011: one class, a code that says what to do,
 * a guard that works on an error of another copy of the library, and a plain form
 * for errors that cross a Worker boundary.
 */
import { describe, expect, it } from "vite-plus/test";
import { taglibError } from "../src/errors/base.ts";
import { ERROR_CATALOG } from "../src/errors/catalog.ts";
import {
  isTagLibError,
  TagLibError,
  type TagLibErrorCode,
} from "../src/errors.ts";

const CODES = {
  INVALID_FORMAT: "input",
  AMBIGUOUS_FORMAT: "input",
  PROPERTY_NOT_STORED: "input",
  UNSUPPORTED_OPERATION: "input",
  FILE_NOT_FOUND: "file",
  PERMISSION_DENIED: "file",
  PATH_OUTSIDE_SANDBOX: "file",
  FILE_CHANGED: "file",
  IO_FAILED: "file",
  SAVE_REFUSED: "save",
  SAVE_FAILED: "save",
  HANDLE_DISPOSED: "handle",
  HANDLE_INVALIDATED: "handle",
  INVALID_ARGUMENT: "argument",
  INITIALIZATION: "runtime",
  ENVIRONMENT: "runtime",
  OUT_OF_MEMORY: "runtime",
  INTERNAL: "internal",
} as const;

const notFound = () =>
  taglibError(
    "FILE_NOT_FOUND",
    "ENOENT: no such file or directory",
    {},
    {
      path: "/music/a.mp3",
      operation: "read",
      cause: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    },
  );

describe("the error catalog", () => {
  it("has every code with its category", () => {
    expect(
      Object.fromEntries(
        Object.entries(ERROR_CATALOG).map(([code, { category }]) => [
          code,
          category,
        ]),
      ),
    ).toStrictEqual(CODES);
  });

  it("gives an error its words, its category and its cause", () => {
    const error = notFound();
    expect({
      isError: error instanceof Error,
      name: error.name,
      code: error.code,
      category: error.category,
      message: error.message,
      path: error.path,
      operation: error.operation,
      details: error.details,
      cause: (error.cause as { code: string }).code,
    }).toStrictEqual({
      isError: true,
      name: "TagLibError",
      code: "FILE_NOT_FOUND",
      category: "file",
      message:
        "The file does not exist: ENOENT: no such file or directory. Check the path. Path: /music/a.mp3",
      path: "/music/a.mp3",
      operation: "read",
      details: {},
      cause: "ENOENT",
    });
  });

  it("puts one full stop behind the reason", () => {
    expect(
      taglibError("HANDLE_INVALIDATED", "A save failed.", {}).message,
    ).toStrictEqual(
      "The file handle is no longer valid: A save failed. Reopen the file.",
    );
  });
});

describe("isTagLibError()", () => {
  it("tells codes apart, and gives each its details", () => {
    const error: unknown = taglibError("SAVE_REFUSED", "no", {
      reason: "partial-load",
    });
    expect([
      isTagLibError(error),
      isTagLibError(error, "SAVE_REFUSED"),
      isTagLibError(error, "SAVE_FAILED", "SAVE_REFUSED"),
      isTagLibError(error, "SAVE_FAILED"),
      isTagLibError(error, "SAVE_REFUSED") && error.details.reason,
    ]).toStrictEqual([true, true, true, false, "partial-load"]);
  });

  it("refuses what only looks like one", () => {
    const plain = { name: "TagLibError", code: "INTERNAL", message: "" };
    expect(
      [new Error("x"), plain, null, undefined, "x", 1].map((value) =>
        isTagLibError(value),
      ),
    ).toStrictEqual([false, false, false, false, false, false]);
  });

  it("knows an error of another copy of the library", async () => {
    // The query makes a second instance of each module, as a second bundle does.
    const other = (await import(
      /* @vite-ignore */ `${new URL("../src/errors/base.ts", import.meta.url).href}?copy`
    )) as { TagLibError: typeof TagLibError };
    const error = new other.TagLibError("INTERNAL", "x", "internal");
    expect([
      error instanceof TagLibError,
      isTagLibError(error, "INTERNAL"),
    ]).toStrictEqual([false, true]);
  });
});

describe("an error that crosses a boundary", () => {
  const shape = (error: TagLibError) => ({
    code: error.code,
    category: error.category,
    message: error.message,
    details: error.details,
    path: error.path,
    operation: error.operation,
    stack: error.stack,
    cause: (error.cause as Error | undefined)?.message,
  });

  it("is the same after JSON and after a structured clone", () => {
    const strict = taglibError("PROPERTY_NOT_STORED", "no tag holds x", {
      keys: ["x"],
      format: "MOD",
    });
    for (const error of [notFound(), strict]) {
      const passed = [
        TagLibError.from(JSON.parse(JSON.stringify(error))),
        TagLibError.from(structuredClone(error.toJSON())),
      ];
      expect(
        passed.map((copy) => [isTagLibError(copy, error.code), shape(copy)]),
      ).toStrictEqual([
        [true, shape(error)],
        [true, shape(error)],
      ]);
    }
  });

  it("keeps a cause that is a TagLibError itself, or no Error", () => {
    const outer = taglibError("SAVE_FAILED", "x", {}, { cause: notFound() });
    const odd = taglibError("INTERNAL", "x", {}, { cause: "text" });
    expect([
      isTagLibError(
        TagLibError.from(JSON.parse(JSON.stringify(outer))).cause,
        "FILE_NOT_FOUND",
      ),
      TagLibError.from(JSON.parse(JSON.stringify(odd))).cause,
    ]).toStrictEqual([true, "text"]);
  });

  it("keeps the cause of a cause", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const cause = new TypeError("fetch failed", { cause: refused });
    const error = taglibError("INITIALIZATION", "x", {}, { cause });
    const copy = TagLibError.from(JSON.parse(JSON.stringify(error)));
    expect((copy.cause as Error).cause).toMatchObject({
      message: "connect ECONNREFUSED",
      code: "ECONNREFUSED",
    });
    refused.cause = cause;
    expect(() => JSON.stringify(error)).not.toThrow();
    // Also where the way back leads over one of its own kind.
    refused.cause = error;
    expect(() => JSON.stringify(error)).not.toThrow();
  });

  it("refuses a value that is no error of this library", () => {
    for (const value of [null, {}, { name: "Error", message: "x" }, "x"]) {
      let thrown: unknown;
      try {
        TagLibError.from(value);
      } catch (error) {
        thrown = error;
      }
      expect(isTagLibError(thrown, "INVALID_ARGUMENT")).toStrictEqual(true);
    }
  });
});

describe("every entry point", () => {
  it("exports the guard", async () => {
    const entries = {
      index: await import("../src/index.ts"),
      "index.browser": await import("../src/index.browser.ts"),
      simple: await import("../src/simple.ts"),
      "simple.browser": await import("../src/simple.browser.ts"),
      folder: await import("../src/folder.ts"),
      "disc-folder": await import("../src/disc-folder.ts"),
      web: await import("../src/web.ts"),
      "web.browser": await import("../src/web.browser.ts"),
      rating: await import("../src/rating.ts"),
    };
    const error = taglibError("INTERNAL" satisfies TagLibErrorCode, "x", {});
    expect(
      Object.entries(entries).filter(
        ([, entry]) =>
          (entry as { isTagLibError?: typeof isTagLibError }).isTagLibError?.(
            error,
          ) !== true,
      ),
    ).toStrictEqual([]);
  });
});
