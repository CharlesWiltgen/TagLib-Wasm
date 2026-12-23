/**
 * Apple's programs keep Sound Check and gapless information in ID3v2 comments with a
 * name of their own, "iTunNORM" and "iTunSMPB": English, in Latin-1. iTunes is reported not
 * to read them in Unicode. MusicBrainz Picard writes them the same way.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { TagLib } from "../src/taglib.ts";
import type { AudioFile } from "../src/taglib/audio-file-interface.ts";
import { FIXTURE_PATH } from "./shared-fixtures.ts";

const FIELDS = [
  ["appleSoundCheck", "iTunNORM", " 000008E0 0000065E", " 00000001 00000002"],
  ["appleGaplessInfo", "iTunSMPB", " 00000000 00000210", " 00000000 00000840"],
] as const;

const latin1 = (data: Uint8Array) => Buffer.from(data).toString("latin1");
const comment = (name: string, text: string) => `\0eng${name}\0${text}`;
const bytes = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));

describe("Apple's data in ID3v2 comments", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (data: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(data.slice());
    const saved = async (
      data: Uint8Array,
      edit: (file: AudioFile) => void,
    ): Promise<Uint8Array> => {
      const file = await open(data);
      edit(file);
      file.save();
      const result = new Uint8Array(file.getFileBuffer());
      file.dispose();
      return result;
    };
    /** An MP3 with these comments and TXXX frames, and a plain comment. */
    const mp3 = async (comments: string[], texts: string[] = []) =>
      saved(new Uint8Array(await readFile(FIXTURE_PATH.mp3)), (file) => {
        const all = [...comments, "\0eng\0Mine"];
        file.setId3v2Frames("COMM", all.map(bytes));
        file.setId3v2Frames("TXXX", texts.map(bytes));
      });
    const state = async (data: Uint8Array, field: string) => {
      const file = await open(data);
      const frames = (id: string) =>
        file.getId3v2Frames(id).map((frame) => latin1(frame.data));
      const result = {
        value: file.getProperty(field),
        inMap: file.properties()[field],
        comment: file.tag().comment,
        COMM: frames("COMM").sort(),
        TXXX: frames("TXXX"),
      };
      file.dispose();
      return result;
    };
    const stored = (field: string, value: string, name: string) => ({
      value: [value],
      inMap: [value],
      comment: "Mine",
      COMM: ["\0eng\0Mine", comment(name, value)],
      TXXX: [],
      field,
    });

    for (const [field, name, value, other] of FIELDS) {
      const title = `[${backend}] ${field}`;
      const check = async (data: Uint8Array, expected: string) =>
        expect({ ...(await state(data, field)), field }).toStrictEqual(
          stored(field, expected, name),
        );

      it(`${title} is read from the comment that iTunes writes`, async () => {
        await check(await mp3([comment(name, value)]), value);
      });

      it(`${title} is written to a comment as iTunes writes it`, async () => {
        const data = await saved(await mp3([]), (file) =>
          file.setProperty(field, value),
        );
        await check(data, value);
      });

      it(`${title} replaces the comment that iTunes wrote`, async () => {
        const data = await saved(await mp3([comment(name, value)]), (file) =>
          file.setProperty(field, other),
        );
        await check(data, other);
      });

      it(`${title} moves out of the TXXX frame that 2.x wrote`, async () => {
        const old = await mp3([], [`\0${name.toUpperCase()}\0${value}`]);
        expect((await state(old, field)).value).toStrictEqual([value]);
        await check(
          await saved(old, (file) => file.setProperty(field, other)),
          other,
        );
      });

      it(`${title} moves unchanged when it is removed first`, async () => {
        const old = await mp3([], [`\0${name.toUpperCase()}\0${value}`]);
        await check(
          await saved(old, (file) => {
            file.removeProperty(field);
            file.setProperty(field, value);
          }),
          value,
        );
      });

      it(`${title} is removed from both places`, async () => {
        const source = await mp3(
          [comment(name, value)],
          [`\0${name.toUpperCase()}\0${value}`],
        );
        const data = await saved(source, (file) => file.removeProperty(field));
        expect(await state(data, field)).toStrictEqual({
          value: undefined,
          inMap: undefined,
          comment: "Mine",
          COMM: ["\0eng\0Mine"],
          TXXX: [],
        });
      });

      it(`${title} stays as it is when properties() is written back`, async () => {
        const source = await mp3([comment(name, value)]);
        const data = await saved(source, (file) =>
          file.setProperties({ ...file.properties(), title: ["New"] }),
        );
        await check(data, value);
      });

      it(`${title} keeps text that Latin-1 cannot hold`, async () => {
        const data = await saved(await mp3([]), (file) =>
          file.setProperty(field, "値"),
        );
        expect((await state(data, field)).value).toStrictEqual(["値"]);
      });
    }
  }
});
