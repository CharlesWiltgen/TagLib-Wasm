import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { fileError, isFileNotFound } from "../src/errors/file-error.ts";
import { NATIVE_ERRORS, nativeError } from "../src/runtime/native-error.ts";

describe("nativeError", () => {
  /** The codes that taglib_core.h gives, by number. */
  const native = new Map(
    [
      ...readFileSync("src/capi/core/taglib_core.h", "utf8").matchAll(
        /^ {4}TL_ERROR_(\w+) = (-\d+)/gm,
      ),
    ].map(([, name, code]) => [Number(code), name]),
  );

  it("has the public error of every native code", () => {
    const publicCodes = Object.fromEntries(
      [...native].map(([code, name]) => [
        name,
        nativeError(code, "why", {}).code,
      ]),
    );
    expect(publicCodes).toStrictEqual({
      INTERNAL: "INTERNAL",
      NOT_AUDIO: "INVALID_FORMAT",
      OUT_OF_MEMORY: "OUT_OF_MEMORY",
      READ_FAILED: "IO_FAILED",
      SAVE_FAILED: "SAVE_FAILED",
      WRONG_FORMAT: "INTERNAL",
      INVALID_VALUE: "INVALID_ARGUMENT",
      AMBIGUOUS_FORMAT: "AMBIGUOUS_FORMAT",
      SAVE_REFUSED: "SAVE_REFUSED",
      DEAD_HANDLE: "HANDLE_INVALIDATED",
    });
  });

  it("has no code that the C++ code does not have", () => {
    expect(
      Object.keys(NATIVE_ERRORS).filter((code) => !native.has(Number(code))),
    ).toStrictEqual([]);
  });

  it("names a code it does not know", () => {
    const { code, message } = nativeError(-77, "what the C++ code says");
    expect({ code, message }).toStrictEqual({
      code: "INTERNAL",
      message:
        "Unexpected failure in TagLib-Wasm: The C++ code failed with code -77, what the C++ code says. Please report it with the cause.",
    });
  });
});

describe("fileError", () => {
  it("tells what to do about an error of each system", () => {
    const named = (name: string) => Object.assign(new Error("why"), { name });
    const coded = (code: string) => Object.assign(new Error("why"), { code });
    const codes = [
      coded("ENOENT"),
      named("NotFound"),
      coded("EACCES"),
      coded("EPERM"),
      named("PermissionDenied"),
      named("NotCapable"),
      coded("EISDIR"),
      new Error("generic"),
      null,
    ].map((error) => fileError(error, {}).code);
    expect(codes).toStrictEqual([
      "FILE_NOT_FOUND",
      "FILE_NOT_FOUND",
      "PERMISSION_DENIED",
      "PERMISSION_DENIED",
      "PERMISSION_DENIED",
      "PERMISSION_DENIED",
      "IO_FAILED",
      "IO_FAILED",
      "IO_FAILED",
    ]);
  });

  it("keeps the error of the system as the cause", () => {
    const cause = new Error("why");
    const error = fileError(cause, { path: "/a.mp3", operation: "read" });
    expect([
      error.code,
      error.path,
      error.operation,
      error.cause,
    ]).toStrictEqual(["IO_FAILED", "/a.mp3", "read", cause]);
    expect(fileError(error, { path: "/b.mp3" })).toBe(error);
  });

  it("knows a missing file from another error", () => {
    expect(
      [Object.assign(new Error(), { code: "ENOENT" }), new Error(), null].map(
        isFileNotFound,
      ),
    ).toStrictEqual([true, false, false]);
  });
});
