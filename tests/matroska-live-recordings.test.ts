/**
 * WebM files written while they were recorded: the segment and its clusters, the blocks of
 * audio, state that their size is unknown. Each file is a tone written by the program it is
 * named after: Firefox 162 and Chrome 159 (MediaRecorder; Chrome with a timeslice), the
 * mediabunny library (appendOnly), and GStreamer's webmmux (streamable).
 */
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { getPreopens } from "../src/runtime/unified-loader/module-loading.ts";
import { WasiToTagLibAdapter } from "../src/runtime/wasi-adapter/adapter.ts";
import { createNodeFsProvider } from "../src/runtime/wasi-fs-node.ts";
import { loadWasiHost } from "../src/runtime/wasi-host-loader.ts";
import { TagLib } from "../src/taglib.ts";
import { createTagLib } from "../src/taglib/taglib-class.ts";
import { expectThrows } from "./_assert-helpers.ts";

const FOLDER = "tests/test-files/matroska";
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const CUES = 0x1c53bb6b;
const TAGS = 0x1254c367;
const SIMPLE_BLOCK = 0xa3;
/** What can stand in a segment, so that it ends a cluster of unknown size. */
const PARTS = new Set([
  CLUSTER,
  CUES,
  TAGS,
  0x114d9b74,
  0x1549a966,
  0x1654ae6b,
]);

type Head = { id: number; start: number; body: number; end?: number };

function headAt(bytes: Uint8Array, start: number): Head {
  const number = (from: number, to: number) =>
    BigInt(`0x0${Buffer.from(bytes.subarray(from, to)).toString("hex")}`);
  const at = start + Math.clz32(bytes[start]) - 23;
  const width = Math.clz32(bytes[at]) - 23;
  const body = at + width;
  // Nothing that can be read: it takes up the rest.
  if (at > start + 4 || width > 8)
    return { id: 0, start, body, end: bytes.length };
  const most = 1n << BigInt(7 * width);
  const size = number(at, body) - most;
  const id = Number(number(start, at));
  return size === most - 1n
    ? { id, start, body }
    : { id, start, body, end: body + Number(size) };
}

/** The segment, its parts, and the audio, all as the file states them. */
function layout(bytes: Uint8Array) {
  let at = 0;
  while (headAt(bytes, at).id !== SEGMENT) {
    at = headAt(bytes, at).end ?? expect.fail("The file has no segment");
  }
  const segment = headAt(bytes, at);
  const end = Math.min(segment.end ?? bytes.length, bytes.length);
  const parts: Head[] = [];
  const audio: string[] = [];
  for (at = segment.body; at < end;) {
    const head = headAt(bytes, at);
    if (PARTS.has(head.id)) parts.push(head);
    if (head.id === SIMPLE_BLOCK) {
      audio.push(
        Buffer.from(bytes.subarray(head.body, head.end)).toString("hex"),
      );
    }
    at = head.id === CLUSTER ? head.body : (head.end ?? head.body);
  }
  return {
    segment,
    parts,
    audio,
    tags: parts.filter(({ id }) => id === TAGS).length,
    clusters: parts.filter(({ id }) => id === CLUSTER),
  };
}

/** The positions of clusters that the index for seeking states. */
function cuePositions(bytes: Uint8Array, at: number, end: number): number[] {
  const positions: number[] = [];
  while (at < end) {
    const { id, body, end: next = end } = headAt(bytes, at);
    // Cues, CuePoint, CueTrackPositions; CueClusterPosition
    if ([CUES, 0xbb, 0xb7].includes(id))
      positions.push(...cuePositions(bytes, body, next));
    if (id === 0xf1)
      positions.push(Buffer.from(bytes).readUIntBE(body, next - body));
    at = next;
  }
  return positions;
}

/**
 * ffmpeg and Chrome skip the first cluster of unknown size in a segment that states its own,
 * once the index leads to the tags. What the index for seeking leads to is a cluster.
 */
function isSound(bytes: Uint8Array): boolean {
  const { segment, clusters, parts } = layout(bytes);
  if (
    segment.end !== undefined &&
    clusters.some(({ end }) => end === undefined)
  )
    return false;
  return leadsToClusters(bytes);
}

const positionsOf = (bytes: Uint8Array) =>
  layout(bytes)
    .parts.filter(({ id }) => id === CUES)
    .flatMap(({ start, end }) => cuePositions(bytes, start, end!));

/** Whether the index for seeking leads to clusters alone. */
function leadsToClusters(bytes: Uint8Array): boolean {
  const { segment, clusters } = layout(bytes);
  const starts = new Set(clusters.map(({ start }) => start - segment.body));
  return positionsOf(bytes).every((at) => starts.has(at));
}

/** The clusters, with all that stands between them. */
function audioOf(bytes: Uint8Array): Buffer {
  const { clusters, parts } = layout(bytes);
  const last = parts.indexOf(clusters.at(-1)!);
  return Buffer.from(bytes.subarray(clusters[0].start, parts[last + 1]?.start));
}

const recordings = Object.fromEntries(
  await Promise.all(
    ["firefox", "chrome", "mediabunny", "gstreamer"].map(async (by) => [
      by,
      new Uint8Array(await readFile(`${FOLDER}/live-${by}.webm`)),
    ]),
  ),
) as Record<"firefox" | "chrome" | "mediabunny" | "gstreamer", Uint8Array>;

/** \a bytes with a segment that states where the file ends, as TagLib alone leaves it. */
function withSegmentSize(bytes: Uint8Array): Uint8Array {
  const sized = Uint8Array.from(bytes);
  const { segment } = layout(sized);
  new DataView(sized.buffer).setBigUint64(
    segment.body - 8,
    (1n << 56n) | BigInt(sized.length - segment.body),
  );
  return sized;
}

/** An element with a size of eight bytes. */
function element(id: number, ...content: Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE((1n << 56n) | BigInt(body.length));
  const name = Buffer.from(id.toString(16).padStart(2, "0"), "hex");
  return Buffer.concat([name, size, body]);
}

const text = (id: number, value: string) => element(id, Buffer.from(value));

function uint32(id: number, value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return element(id, bytes);
}

/** Tags with a title. */
const titled = (title: string) =>
  element(
    TAGS,
    element(
      0x7373,
      element(0x63c0),
      element(0x67c8, text(0x45a3, "TITLE"), text(0x4487, title)),
    ),
  );

/** The index for seeking, with one entry for each of \a positions. */
const cuesTo = (positions: number[]) =>
  element(
    CUES,
    ...positions.map((at, i) =>
      element(
        0xbb,
        uint32(0xb3, i),
        element(0xb7, uint32(0xf7, 1), uint32(0xf1, at)),
      ),
    ),
  );

/**
 * The recording by mediabunny with an index that leads to Info alone, and what \a cues gives
 * for the positions of the clusters. One byte states that the size of the segment is unknown.
 */
function withUnlistedCues(cues: (positions: number[]) => Buffer): Uint8Array {
  const source = recordings.mediabunny;
  const { segment, clusters, parts } = layout(source);
  const seekHead = (at: number) =>
    element(
      0x114d9b74,
      element(0x4dbb, uint32(0x53ab, 0x1549a966), uint32(0x53ac, at)),
    );
  const shift = seekHead(0).length;
  return Buffer.concat([
    source.subarray(0, segment.body),
    seekHead(shift),
    source.subarray(segment.body, parts.find(({ id }) => id === CUES)!.start),
    cues(clusters.map(({ start }) => start - segment.body + shift)),
  ]);
}

describe("a WebM file that was written while it was recorded", () => {
  for (const backend of ["wasi", "emscripten"] as const) {
    const open = async (bytes: Uint8Array) =>
      (await TagLib.initialize({ forceWasmType: backend })).open(bytes.slice());
    const saved = async (
      bytes: Uint8Array,
      fields: Record<string, string[]>,
    ) => {
      using file = await open(bytes);
      file.setProperties(fields);
      expect(file.save()).toBe(true);
      return file.getFileBuffer().slice();
    };
    const read = async (bytes: Uint8Array) => {
      using file = await open(bytes);
      const { title, artist } = file.properties();
      return { title, artist };
    };

    for (const [by, source] of Object.entries(recordings)) {
      it(`[${backend}] ${by}: an edit is read back and leaves all of the audio`, async () => {
        const once = await saved(source, { title: ["One"], artist: ["Ann"] });
        const twice = await saved(once, { title: ["Another title"] });
        for (const [bytes, title] of [
          [once, "One"],
          [twice, "Another title"],
        ] as const) {
          expect({
            ...(await read(bytes)),
            tags: layout(bytes).tags,
            isSound: isSound(bytes),
            isSameAudio: audioOf(bytes).equals(audioOf(source)),
          }).toStrictEqual({
            title: [title],
            artist: ["Ann"],
            tags: 1,
            isSound: true,
            isSameAudio: true,
          });
        }
      });

      it(`[${backend}] ${by}: reading changes nothing`, async () => {
        using file = await open(source);
        file.properties();
        expect(Buffer.from(file.getFileBuffer()).equals(source)).toBe(true);
      });

      it(`[${backend}] ${by}: an edit of a file that breaks off is read back, or refused`, async () => {
        const cut = source.slice(0, layout(source).clusters.at(-1)!.body + 40);
        // The others have neither an index nor tags in front of the audio.
        if (by === "firefox" || by === "gstreamer") {
          const bytes = await saved(cut, { title: ["One"] });
          expect([(await read(bytes)).title, isSound(bytes)]).toStrictEqual([
            ["One"],
            true,
          ]);
          return;
        }
        using file = await open(cut);
        file.setProperties({ title: ["One"] });
        expectThrows(() => file.save(), "SAVE_REFUSED", "unreadable-parts");
        expect(Buffer.from(file.getFileBuffer()).equals(cut)).toBe(true);
      });
    }

    it(`[${backend}] tags behind the clusters are found, and edited in their place`, async () => {
      const source = withSegmentSize(
        new Uint8Array(Buffer.concat([recordings.chrome, titled("Hidden")])),
      );
      const bytes = await saved(source, { artist: ["Ann"] });
      expect([
        await read(source),
        await read(bytes),
        layout(bytes).tags,
        isSound(bytes),
      ]).toStrictEqual([
        { title: ["Hidden"], artist: undefined },
        { title: ["Hidden"], artist: ["Ann"] },
        1,
        true,
      ]);
    });

    it(`[${backend}] tags are found behind clusters of which only some state a size`, async () => {
      const { segment, clusters } = layout(recordings.chrome);
      const [first, second] = clusters;
      const source = Buffer.concat([
        recordings.chrome.subarray(0, first.start),
        element(CLUSTER, recordings.chrome.subarray(first.body, second.start)),
        recordings.chrome.subarray(second.start),
        titled("Hidden"),
      ]);
      expect(segment.end).toBe(undefined);
      expect(await read(withSegmentSize(source))).toStrictEqual({
        title: ["Hidden"],
        artist: undefined,
      });
    });

    it(`[${backend}] tags are found behind a cluster of eight bytes`, async () => {
      const source = Buffer.concat([
        recordings.chrome.subarray(
          0,
          layout(recordings.chrome).clusters[0].start,
        ),
        Buffer.from("1f43b675ffe78105", "hex"),
        titled("Hidden"),
      ]);
      expect((await read(source)).title).toStrictEqual(["Hidden"]);
    });

    it(`[${backend}] a file opens that has more tags behind the clusters than TagLib reads`, async () => {
      // TagLib-Wasm 3.0.3 added others with every save of such a file.
      const source = Buffer.concat([
        recordings.chrome,
        ...Array.from({ length: 300 }, (_, i) => titled(`Title ${i}`)),
      ]);
      using file = await open(source);
      expect(file.audioProperties()?.sampleRate).toBe(48000);
      file.setProperties({ title: ["One"] });
      expectThrows(() => file.save(), "SAVE_REFUSED", "too-many-fields");
    });

    it(`[${backend}] an index for seeking that TagLib does not read stays right`, async () => {
      const source = withUnlistedCues(cuesTo);
      expect(isSound(source)).toBe(true);
      const bytes = await saved(source, { title: ["One"] });
      expect([(await read(bytes)).title, isSound(bytes)]).toStrictEqual([
        ["One"],
        true,
      ]);
    });

    // TagLib up to 2.3.2 widened the size of the segment, and moved the positions in the index too far.
    it(`[${backend}] an index for seeking stays right where the size of the segment has no room`, async () => {
      const { segment } = layout(recordings.mediabunny);
      const size = Buffer.alloc(2);
      size.writeUInt16BE(
        0x4000 | (recordings.mediabunny.length - segment.body),
      );
      const source = Buffer.concat([
        recordings.mediabunny.subarray(0, segment.start + 4),
        size,
        recordings.mediabunny.subarray(segment.body),
      ]);
      using file = await open(source);
      file.addPicture({
        type: "FrontCover",
        mimeType: "image/png",
        data: new Uint8Array(20_000),
      });
      file.save();
      const bytes = new Uint8Array(file.getFileBuffer());
      expect(layout(bytes).segment.body).toBe(layout(source).segment.body + 6);
      expect(positionsOf(bytes)).toHaveLength(6);
      expect(leadsToClusters(bytes)).toBe(true);
    });

    it(`[${backend}] an index for seeking that is nested without end does no harm`, async () => {
      const levels = 20_000;
      const nested = Buffer.concat(
        Array.from({ length: levels }, (_, i) => {
          const head = Buffer.alloc(9);
          head.writeBigUInt64BE((1n << 56n) | BigInt(9 * (levels - 1 - i)), 1);
          head[0] = 0xb7;
          return head;
        }),
      );
      const source = withUnlistedCues(() =>
        element(CUES, element(0xbb, nested)),
      );
      expect(
        (await read(await saved(source, { title: ["One"] }))).title,
      ).toStrictEqual(["One"]);
    });

    it(`[${backend}] thousands of rows of clusters open without a wait`, async () => {
      const row = Buffer.concat([
        Buffer.from("1f43b675ffe78105", "hex"),
        element(CUES),
      ]);
      const source = Buffer.concat([
        recordings.chrome.subarray(
          0,
          layout(recordings.chrome).clusters[0].start,
        ),
        ...Array.from({ length: 30_000 }, () => row),
      ]);
      const start = performance.now();
      await read(source);
      expect(performance.now() - start).toBeLessThan(2000);
    });

    it(`[${backend}] a file with sizes that do not go together is put right`, async () => {
      const broken = withSegmentSize(recordings.firefox);
      expect(isSound(broken)).toBe(false);
      expect(isSound(await saved(broken, { title: ["One"] }))).toBe(true);
    });

    it(`[${backend}] what stands behind the segment does not become a part of it`, async () => {
      const sized = withSegmentSize(
        await saved(recordings.firefox, { title: ["Old"] }),
      );
      const bytes = await saved(Buffer.concat([sized, Buffer.alloc(200)]), {
        title: ["One"],
      });
      const { end } = layout(bytes).segment;
      expect([(await read(bytes)).title, bytes.length - end!]).toStrictEqual([
        ["One"],
        200,
      ]);
    });

    it(`[${backend}] tags are not added behind a cluster that TagLib cannot step over`, async () => {
      const [, second] = layout(recordings.chrome).clusters;
      const source = Buffer.concat([
        recordings.chrome.subarray(0, second.start),
        // A group of blocks can state no unknown size.
        Buffer.from("a0ff", "hex"),
        recordings.chrome.subarray(second.start),
      ]);
      using file = await open(source);
      file.setProperties({ title: ["One"] });
      expectThrows(() => file.save(), "SAVE_REFUSED", "unreadable-parts");
    });

    it(`[${backend}] a damaged cluster stays as it is, and nothing is added out of reach`, async () => {
      const damaged = ({ firefox, chrome }: typeof recordings) =>
        [firefox, chrome].map((source) => {
          const bytes = source.slice();
          const [first] = layout(bytes).clusters;
          return bytes.fill(0, first.body + 3, first.body + 6);
        });
      const [firefox, chrome] = damaged(recordings);
      const bytes = await saved(firefox, { title: ["One"] });
      const audio = firefox.subarray(layout(firefox).clusters[0].start);
      expect([
        (await read(bytes)).title,
        Buffer.from(bytes).includes(Buffer.from(audio)),
        layout(bytes).segment.end,
      ]).toStrictEqual([["One"], true, undefined]);
      using file = await open(chrome);
      file.setProperties({ title: ["One"] });
      expectThrows(() => file.save(), "SAVE_REFUSED", "unreadable-parts");
    });

    it(`[${backend}] a file opened by its path is saved the same`, async () => {
      const folder = await mkdtemp(join(tmpdir(), "live-"));
      try {
        for (const [by, source] of Object.entries(recordings)) {
          const path = join(folder, `${by}.webm`);
          await copyFile(`${FOLDER}/live-${by}.webm`, path);
          const taglib = await TagLib.initialize({ forceWasmType: backend });
          {
            using file = await taglib.open(path);
            file.setProperties({ title: ["One"] });
            await file.saveToFile();
          }
          const bytes = new Uint8Array(await readFile(path));
          expect(
            Buffer.from(bytes).equals(await saved(source, { title: ["One"] })),
          ).toBe(true);
        }
      } finally {
        await rm(folder, { recursive: true });
      }
    });
  }

  // TagLib reads the head of each block with several reads of a byte or two.
  it("[wasi] a long recording is not read from the disk once for each block", async () => {
    const blocks = 20_000;
    const block = element(SIMPLE_BLOCK, Buffer.alloc(300, 0x55));
    const [cluster] = layout(recordings.chrome).clusters;
    const bytes = Buffer.concat([
      recordings.chrome.subarray(0, cluster.start),
      ...Array.from({ length: blocks / 50 }, () => [
        Buffer.from("1f43b67501ffffffffffffffe78100", "hex"),
        ...Array.from({ length: 50 }, () => block),
      ]).flat(),
    ]);
    let reads = 0;
    const node = await createNodeFsProvider();
    const folder = await mkdtemp(join(tmpdir(), "live-"));
    try {
      const path = join(folder, "long.webm");
      await writeFile(path, bytes);
      using wasi = await loadWasiHost({
        wasmPath: "build/taglib-wasi.wasm",
        preopens: getPreopens(),
        fs: {
          ...node,
          openSync(name, options) {
            const handle = node.openSync(name, options);
            return {
              ...handle,
              readSync(target) {
                reads++;
                return handle.readSync(target);
              },
            };
          },
        },
      });
      const adapter = new WasiToTagLibAdapter(wasi);
      Object.assign(adapter, { isWasi: true });
      using file = await createTagLib(adapter).open(path);
      expect(file.audioProperties()?.sampleRate).toBe(48000);
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThan(blocks / 2);
    } finally {
      await rm(folder, { recursive: true });
    }
  });
});
