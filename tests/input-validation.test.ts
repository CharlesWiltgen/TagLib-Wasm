/**
 * @fileoverview Input validation tests for both backends.
 *
 * Tests boundary conditions, malformed input, and error handling
 * to ensure both backends fail gracefully on bad data.
 */

import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { expectDefined, expectRejects } from "./_assert-helpers.ts";
import {
  type BackendAdapter,
  forEachBackend,
  readFixture,
} from "./backend-adapter.ts";

forEachBackend("Input Validation", (adapter: BackendAdapter) => {
  beforeAll(async () => {
    await adapter.init();
  });

  afterAll(async () => {
    await adapter.dispose();
  });

  const rejected = (bytes: Uint8Array) =>
    expectRejects(adapter.readTags(bytes, "mp3"), "INVALID_FORMAT");

  const NO_TAGS = {
    title: "",
    artist: "",
    album: "",
    genre: "",
    comment: "",
    year: 0,
    track: 0,
  };

  it("should reject empty buffer (0 bytes)", async () => {
    await rejected(new Uint8Array(0));
  });

  it("should reject tiny buffer (< 128 bytes)", async () => {
    await rejected(new Uint8Array(64));
  });

  it("should reject non-audio bytes (not audio)", async () => {
    // Deterministic payload — see the twin fix in format-detection.test.ts:
    // `crypto.getRandomValues` can randomly produce a real signature and
    // legitimately open, which made this assertion flaky.
    const notAudio = new Uint8Array(1024);
    notAudio.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await rejected(notAudio);
  });

  it("should read the whole frames of a file cut off inside its tag", async () => {
    const full = await readFixture("mp3");
    // The tag is 359 bytes long, and the title is behind the cut.
    expect(await adapter.readTags(full.slice(0, 256), "mp3")).toStrictEqual({
      ...NO_TAGS,
      artist: "Prince",
      genre: "R&B",
      track: 10,
    });
  });

  it("should store a long title whole", async () => {
    const title = "A".repeat(10_000);
    const modified = await adapter.writeTags(
      await readFixture("flac"),
      { title },
      "flac",
    );
    expectDefined(modified);
    expect((await adapter.readTags(modified, "flac")).title).toBe(title);
  });

  it("should handle buffer with all zeros", async () => {
    await rejected(new Uint8Array(4096));
  });

  it("should read no tags from an ID3v2 tag of zeros without audio", async () => {
    const corrupt = new Uint8Array(512);
    // "ID3", version 4, no flags, and a size of 16 bytes.
    corrupt.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0x10]);
    expect(await adapter.readTags(corrupt, "mp3")).toStrictEqual(NO_TAGS);
  });
});
