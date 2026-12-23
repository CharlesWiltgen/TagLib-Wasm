import { afterEach, describe, expect, it } from "vite-plus/test";
import { noFileSystem } from "../errors/file-error.ts";
import {
  _resetPlatformIO,
  _setPlatformIOForTesting,
  type PlatformIO,
} from "../runtime/platform-io.ts";
import { writeFileData } from "./write.ts";

function ioWithWrite(writeFile: PlatformIO["writeFile"]): PlatformIO {
  return {
    readFile: async () => ({ data: new Uint8Array(), identity: undefined }),
    writeFile,
    stat: async () => ({ size: 0 }),
    async *readDir() {},
    rename: async () => {},
    unlink: async () => {},
  };
}

afterEach(() => {
  _resetPlatformIO();
});

describe("writeFileData", () => {
  it("gives a failure of the system the code of a file error", async () => {
    _setPlatformIOForTesting(
      ioWithWrite(async () => {
        throw new Error("disk full");
      }),
    );

    await expect(
      writeFileData("/music/song.mp3", new Uint8Array([1])),
    ).rejects.toMatchObject({
      code: "IO_FAILED",
      operation: "write",
      path: "/music/song.mp3",
      message: expect.stringContaining("disk full") as string,
    });
  });

  it("passes an error of our own through unchanged", async () => {
    const passthrough = noFileSystem("write");
    _setPlatformIOForTesting(
      ioWithWrite(async () => {
        throw passthrough;
      }),
    );

    let thrown: unknown;
    try {
      await writeFileData("/music/song.mp3", new Uint8Array([1]));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(passthrough);
  });
});
