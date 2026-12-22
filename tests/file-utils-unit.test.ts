import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectDefined, expectRejects } from "./_assert-helpers.ts";
import {
  copyCoverArt,
  exportCoverArt,
  exportPictureByType,
  findCoverArtFiles,
  importPictureWithType,
  loadPictureFromFile,
  savePictureToFile,
} from "../src/file-utils/index.ts";
import {
  applyPictures,
  readPictures,
  setBufferMode,
} from "../src/simple/index.ts";
import type { Picture, PictureType } from "../src/types.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

setBufferMode(true);
const TEMP_DIR = await mkdtemp(join(tmpdir(), "taglib-"));

afterAll(async () => {
  await rm(TEMP_DIR, { recursive: true });
});

describe("loadPictureFromFile", () => {
  it("should load JPEG as Picture with correct MIME type", async () => {
    // Create a fake image file
    const imagePath = `${TEMP_DIR}/test-cover.jpg`;
    const fakeImageData = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    await writeFile(imagePath, fakeImageData);

    const pic = await loadPictureFromFile(imagePath);
    expect(pic.mimeType).toStrictEqual("image/jpeg");
    expect(pic.data).toStrictEqual(fakeImageData);
    expect(pic.type).toStrictEqual("FrontCover");
    expect(pic.description).toStrictEqual("test-cover.jpg");
  });

  it("should detect PNG MIME type", async () => {
    const imagePath = `${TEMP_DIR}/test-cover.png`;
    await writeFile(imagePath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const pic = await loadPictureFromFile(imagePath);
    expect(pic.mimeType).toStrictEqual("image/png");
  });

  it("should detect WebP MIME type", async () => {
    const imagePath = `${TEMP_DIR}/test-cover.webp`;
    await writeFile(imagePath, new Uint8Array([1, 2, 3]));

    const pic = await loadPictureFromFile(imagePath);
    expect(pic.mimeType).toStrictEqual("image/webp");
  });

  it("should accept custom type and description", async () => {
    const imagePath = `${TEMP_DIR}/test-back.jpg`;
    await writeFile(imagePath, new Uint8Array([1, 2, 3]));

    const pic = await loadPictureFromFile(imagePath, "BackCover", {
      description: "Back Cover Art",
    });
    expect(pic.type).toStrictEqual("BackCover");
    expect(pic.description).toStrictEqual("Back Cover Art");
  });

  it("should accept Lyricist type", async () => {
    const imagePath = `${TEMP_DIR}/test-numeric.jpg`;
    await writeFile(imagePath, new Uint8Array([1, 2, 3]));

    const pic = await loadPictureFromFile(imagePath, "Lyricist");
    expect(pic.type).toStrictEqual("Lyricist");
  });

  it("should accept custom MIME type override", async () => {
    const imagePath = `${TEMP_DIR}/test-custom.bin`;
    await writeFile(imagePath, new Uint8Array([1, 2, 3]));

    const pic = await loadPictureFromFile(imagePath, "FrontCover", {
      mimeType: "image/bmp",
    });
    expect(pic.mimeType).toStrictEqual("image/bmp");
  });

  it("should default to image/jpeg for unknown extension", async () => {
    const imagePath = `${TEMP_DIR}/test-unknown.xyz`;
    await writeFile(imagePath, new Uint8Array([1, 2, 3]));

    const pic = await loadPictureFromFile(imagePath);
    expect(pic.mimeType).toStrictEqual("image/jpeg");
  });
});

describe("savePictureToFile", () => {
  it("should write picture data to file", async () => {
    const imagePath = `${TEMP_DIR}/saved-picture.jpg`;
    const pictureData = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 10, 20, 30]);

    await savePictureToFile(
      {
        mimeType: "image/jpeg",
        data: pictureData,
        type: "FrontCover",
      },
      imagePath,
    );

    const readBack = new Uint8Array(await readFile(imagePath));
    expect(new Uint8Array(readBack)).toStrictEqual(pictureData);
  });
});

describe("exportCoverArt", () => {
  it("writes no image when there is no cover art", async () => {
    // Create an MP3 with no cover art
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const noCoverBuffer = await (async () => {
      const { applyPictures } = await import("../src/simple/index.ts");
      return applyPictures(new Uint8Array(original), []);
    })();
    const noCoverPath = `${TEMP_DIR}/no-cover.mp3`;
    await writeFile(noCoverPath, noCoverBuffer);

    const imagePath = `${TEMP_DIR}/out.jpg`;
    await writeFile(imagePath, new Uint8Array([1, 2, 3]));
    expect(await exportCoverArt(noCoverPath, imagePath)).toBeUndefined();
    expect(
      await exportPictureByType(noCoverPath, imagePath, "BackCover"),
    ).toBeUndefined();
    expect([...(await readFile(imagePath))]).toStrictEqual([1, 2, 3]);
  });

  it("says what it wrote", async () => {
    const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]);
    const audioPath = `${TEMP_DIR}/with-back.mp3`;
    const imagePath = `${TEMP_DIR}/back.png`;
    await writeFile(
      audioPath,
      await applyPictures(new Uint8Array(await readFile(FIXTURE_PATH.mp3)), [
        { mimeType: "image/png", data, type: "BackCover" },
      ]),
    );
    const written = {
      path: imagePath,
      mimeType: "image/png",
      type: "BackCover",
      size: data.length,
    };
    expect(await exportCoverArt(audioPath, imagePath)).toStrictEqual(written);
    expect(
      await exportPictureByType(audioPath, imagePath, "BackCover"),
    ).toStrictEqual(written);
    expect(new Uint8Array(await readFile(imagePath))).toStrictEqual(data);
  });
});

describe("findCoverArtFiles", () => {
  it("should return empty when no cover files exist", async () => {
    const emptyDir = `${TEMP_DIR}/empty-music-dir`;
    await mkdir(emptyDir, { recursive: true });
    const fakePath = `${emptyDir}/track.mp3`;
    await writeFile(fakePath, new Uint8Array([1]));

    const result = await findCoverArtFiles(fakePath);
    expect(result.front).toStrictEqual(undefined);
    expect(result.back).toStrictEqual(undefined);
    expect(result.folder).toStrictEqual(undefined);
  });

  it("should find cover.jpg in same directory", async () => {
    const musicDir = `${TEMP_DIR}/music-with-cover`;
    await mkdir(musicDir, { recursive: true });
    await writeFile(`${musicDir}/track.mp3`, new Uint8Array([1]));
    await writeFile(`${musicDir}/cover.jpg`, new Uint8Array([0xff, 0xd8]));

    const result = await findCoverArtFiles(`${musicDir}/track.mp3`);
    expect(result.front).toStrictEqual(`${musicDir}/cover.jpg`);
  });

  it("should find folder.png", async () => {
    const musicDir = `${TEMP_DIR}/music-with-folder`;
    await mkdir(musicDir, { recursive: true });
    await writeFile(`${musicDir}/track.mp3`, new Uint8Array([1]));
    await writeFile(`${musicDir}/folder.png`, new Uint8Array([0x89, 0x50]));

    const result = await findCoverArtFiles(`${musicDir}/track.mp3`);
    expect(result.folder).toStrictEqual(`${musicDir}/folder.png`);
  });
});

describe("copyCoverArt", () => {
  const picture = (type: "FrontCover" | "BackCover"): Picture => ({
    mimeType: "image/png",
    data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]),
    type,
  });
  const audio = async (name: string, pictures: Picture[]): Promise<string> => {
    const original = new Uint8Array(await readFile(FIXTURE_PATH.mp3));
    const path = `${TEMP_DIR}/${name}.mp3`;
    await writeFile(path, await applyPictures(original, pictures));
    return path;
  };

  it("leaves the target as it is when there is nothing to copy", async () => {
    const source = await audio("copy-none", []);
    const target = await audio("copy-target", [picture("BackCover")]);
    const before = await readFile(target);
    expect(await copyCoverArt(source, target)).toStrictEqual(0);
    expect(await copyCoverArt(source, target, { copyAll: true })).toStrictEqual(
      0,
    );
    expect(await readFile(target)).toStrictEqual(before);
  });

  it("says how many pictures the target holds", async () => {
    const source = await audio("copy-two", [
      picture("FrontCover"),
      picture("BackCover"),
    ]);
    const target = await audio("copy-to", []);
    expect(await copyCoverArt(source, target)).toStrictEqual(1);
    expect(await readPictures(target)).toHaveLength(1);
    expect(await copyCoverArt(source, target, { copyAll: true })).toStrictEqual(
      2,
    );
    expect(await readPictures(target)).toHaveLength(2);
  });
});

describe("importPictureWithType", () => {
  it("should import a picture with specific type into an audio file", async () => {
    const tempAudio = `${TEMP_DIR}/import-test.mp3`;
    const tempImage = `${TEMP_DIR}/test-import.jpg`;

    await copyFile(FIXTURE_PATH.mp3, tempAudio);
    await writeFile(
      tempImage,
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    );

    await importPictureWithType(tempAudio, tempImage, "BackCover", {
      description: "Test back cover",
    });

    const pictures = await readPictures(tempAudio);
    const backCovers = pictures.filter((p) => p.type === "BackCover");
    expectDefined(backCovers[0]);
    expect(backCovers[0].mimeType).toStrictEqual("image/jpeg");
  });

  it.skipIf(process.platform === "win32")(
    "preserves the destination file mode through transactional publication",
    async () => {
      const tempAudio = `${TEMP_DIR}/import-mode.mp3`;
      const tempImage = `${TEMP_DIR}/test-mode.png`;
      await copyFile(FIXTURE_PATH.mp3, tempAudio);
      await chmod(tempAudio, 0o640);
      await writeFile(
        tempImage,
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      const before = await stat(tempAudio);

      await importPictureWithType(tempAudio, tempImage, "FrontCover");

      const info = await stat(tempAudio);
      expect(info.mode & 0o777).toStrictEqual(0o640);
      expect(
        info.ino,
        "transactional publication replaces the inode atomically",
      ).not.toStrictEqual(before.ino);
    },
  );
});
