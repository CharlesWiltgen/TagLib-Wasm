/**
 * Bytes that the library gives go into `new Blob()`, `new Response()` and Web Crypto as they
 * are (taglib-8yd0). Since TypeScript 5.9 those take only bytes on a plain ArrayBuffer, so
 * the types must say so, and it must be true: also when the input is on shared memory.
 */
import { readFile } from "node:fs/promises";
import { expect, expectTypeOf, it } from "vite-plus/test";
import { bwf, loadPictureFromFile, TagLib } from "../src/index.ts";
import type {
  AudioFile,
  ExtendedTag,
  Id3v2Frame,
  MP4FreeformItem,
  Picture,
} from "../src/index.ts";
import * as simple from "../src/simple.ts";
import * as web from "../src/web.ts";

type Plain = Uint8Array<ArrayBuffer>;
type Given<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>;

it("every function that returns bytes says they are on a plain ArrayBuffer", () => {
  expectTypeOf<
    Given<typeof simple.applyTags>["bytes"]
  >().toEqualTypeOf<Plain>();
  expectTypeOf<Given<typeof simple.clearTags>>().toEqualTypeOf<Plain>();
  expectTypeOf<Given<typeof simple.applyPictures>>().toEqualTypeOf<Plain>();
  expectTypeOf<Given<typeof simple.addPicture>>().toEqualTypeOf<Plain>();
  expectTypeOf<Given<typeof simple.clearPictures>>().toEqualTypeOf<Plain>();
  expectTypeOf<Given<typeof simple.applyCoverArt>>().toEqualTypeOf<Plain>();
  expectTypeOf<
    Given<typeof simple.replacePictureByType>
  >().toEqualTypeOf<Plain>();
  expectTypeOf<
    Given<typeof web.setCoverArtFromCanvas>
  >().toEqualTypeOf<Plain>();
  expectTypeOf<ReturnType<AudioFile["getFileBuffer"]>>().toEqualTypeOf<Plain>();
  const edit = (taglib: TagLib, bytes: Uint8Array) =>
    taglib.edit(bytes, () => undefined);
  expectTypeOf<Given<typeof edit>>().toEqualTypeOf<Plain>();

  expectTypeOf<Given<typeof simple.readCoverArt>>().toEqualTypeOf<
    Plain | undefined
  >();
  expectTypeOf<
    Given<typeof simple.readPictures>[0]["data"]
  >().toEqualTypeOf<Plain>();
  expectTypeOf<
    ReturnType<AudioFile["getPictures"]>[0]["data"]
  >().toEqualTypeOf<Plain>();
  expectTypeOf<
    Given<typeof web.canvasToPicture>["data"]
  >().toEqualTypeOf<Plain>();
  expectTypeOf<
    Given<typeof web.imageFileToPicture>["data"]
  >().toEqualTypeOf<Plain>();
  expectTypeOf<
    Given<typeof web.dataURLToPicture>["data"]
  >().toEqualTypeOf<Plain>();
  expectTypeOf<
    Given<typeof loadPictureFromFile>["data"]
  >().toEqualTypeOf<Plain>();
  const cover = (file: AudioFile) =>
    simple.findPictureByType(file.getPictures(), "FrontCover")?.data;
  expectTypeOf<ReturnType<typeof cover>>().toEqualTypeOf<Plain | undefined>();

  expectTypeOf<
    ReturnType<AudioFile["getId3v2Frames"]>[0]["data"]
  >().toEqualTypeOf<Plain>();
  expectTypeOf<NonNullable<ExtendedTag["bextData"]>>().toEqualTypeOf<Plain>();
  expectTypeOf<ReturnType<AudioFile["getBextData"]>>().toEqualTypeOf<
    Plain | undefined
  >();
  expectTypeOf<
    ReturnType<AudioFile["getMP4FreeformItems"]>[0]["value"]
  >().toEqualTypeOf<string | number | Plain>();
  expectTypeOf<ReturnType<typeof bwf.encodeBext>>().toEqualTypeOf<Plain>();
});

it("what a caller gives may still be on any memory", () => {
  expectTypeOf<Picture["data"]>().toEqualTypeOf<Uint8Array>();
  expectTypeOf<Id3v2Frame["data"]>().toEqualTypeOf<Uint8Array>();
  expectTypeOf<
    Extract<MP4FreeformItem["value"], object>
  >().toEqualTypeOf<Uint8Array>();
  expectTypeOf<Picture[]>().toExtend<
    Parameters<typeof simple.findPictureByType>[0]
  >();
});

it("a list that is read gives plain bytes, and takes items on any memory", () => {
  const edit = (
    file: AudioFile,
    mine: Picture,
    item: MP4FreeformItem,
    frame: Id3v2Frame,
  ) => {
    const pictures = file.getPictures();
    pictures.push(mine);
    pictures.unshift({ ...mine, type: "BackCover" });
    pictures.splice(0, 1, mine);
    pictures.fill(mine, 0, 1);
    expectTypeOf(pictures.includes(mine)).toEqualTypeOf<boolean>();
    expectTypeOf(pictures.indexOf(mine)).toEqualTypeOf<number>();
    expectTypeOf(pictures.lastIndexOf(mine)).toEqualTypeOf<number>();
    file.setPictures(pictures.concat(mine));
    const items = file.getMP4FreeformItems();
    items.push(item);
    file.setMP4FreeformItems(items);
    const frames = file.getId3v2Frames("PRIV");
    frames.push(frame);
    file.setId3v2Frames(
      "PRIV",
      frames.map(({ data }) => data),
    );
    return pictures.map((picture) => picture.data);
  };
  expectTypeOf(edit).returns.toEqualTypeOf<Plain[]>();
  const addTo = async (mine: Picture) => {
    const pictures = await simple.readPictures("song.mp3");
    pictures.push(mine);
    for (const { data } of pictures) expectTypeOf(data).toEqualTypeOf<Plain>();
  };
  expectTypeOf(addTo).toBeFunction();
  expectTypeOf<simple.PictureList>().toEqualTypeOf<
    simple.OpenList<Picture<Plain>, Picture>
  >();
});

it("the strict bytes survive the usual ways to read a list", () => {
  const read = (file: AudioFile, pictures: simple.PictureList) => {
    const [item] = file.getMP4FreeformItems();
    return {
      from: Array.from(pictures, ({ data }) => data),
      set: [...new Set(pictures)].map(({ data }) => data),
      mapped: file.getPictures().map(({ data }) => data),
      frames: file.getId3v2Frames().map(({ data }) => data),
      atoms: item.value instanceof Uint8Array ? [item.value] : [],
    };
  };
  expectTypeOf(read).returns.toEqualTypeOf<
    Record<"from" | "set" | "mapped" | "frames" | "atoms", Plain[]>
  >();
});

it("a picture is found in any list of pictures, also one that is written out", () => {
  const data: Uint8Array = new Uint8Array(1);
  const cover = { mimeType: "image/png", type: "FrontCover", data } as const;
  const given: Picture = { ...cover, description: "Mine" };

  expect({
    literal: simple.findPictureByType([cover], "FrontCover")?.description,
    empty: simple.findPictureByType([], "FrontCover")?.data,
    given: simple.findPictureByType([given], "FrontCover")?.description,
  }).toEqual({ literal: undefined, empty: undefined, given: "Mine" });
});

const shared = (bytes: Uint8Array): Uint8Array => {
  const view = new Uint8Array(new SharedArrayBuffer(bytes.length));
  view.set(bytes);
  return view;
};

for (const forceWasmType of ["wasi", "emscripten"] as const) {
  it(`[${forceWasmType}] bytes and pictures are plain, though the input is on shared memory`, async () => {
    const taglib = await TagLib.initialize({ forceWasmType });
    const fixture = new URL(
      "./test-files/mp3/kiss-snippet.mp3",
      import.meta.url,
    );
    const input = shared(new Uint8Array(await readFile(fixture)));
    const picture: Picture = {
      mimeType: "image/png",
      type: "FrontCover",
      data: shared(new Uint8Array([1, 2, 3])),
    };

    using file = await taglib.open(input);
    const untouched = file.getFileBuffer();
    file.setPictures([picture]);
    const [unsaved] = file.getPictures();
    file.save();
    const [saved] = file.getPictures();
    const plain = {
      untouched,
      unsaved: unsaved.data,
      saved: saved.data,
      whole: file.getFileBuffer(),
      edited: await taglib.edit(input, () => undefined),
      frame: file.getId3v2Frames("APIC")[0].data,
    };

    expect(
      Object.entries(plain).filter(
        ([, bytes]) => !(bytes.buffer instanceof ArrayBuffer),
      ),
    ).toEqual([]);
    expect(await new Blob([saved.data]).arrayBuffer()).toEqual(
      new Uint8Array([1, 2, 3]).buffer,
    );
  });
}
