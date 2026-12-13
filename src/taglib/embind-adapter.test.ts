/**
 * The Embind commit boundary (architecture change 2, taglib-kabx.2): a wrapped
 * handle is a RENDER TARGET. The one commit coordinator derives it from the
 * committed baseline, replays the captured record, and calls `save()` exactly
 * once; adoption into the editing handle happens afterwards, outside this
 * wrapper. A post-commit adoption failure must leave the committed edits
 * settled and must invalidate the stale native reads.
 *
 * These are unit tests over the wrapper boundary: the fakes record which
 * handle received the delta, so the apply target itself is the observable.
 */

import { describe, expect, it } from "vite-plus/test";
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";

interface SetDeltaCall {
  readonly delta: Record<string, string[]>;
}

interface FakeRaw extends EmbindFileHandle {
  readonly setDeltaCalls: SetDeltaCall[];
  readonly saveCalls: { count: number };
  readonly loadCalls: Uint8Array[];
  buffer: Uint8Array;
}

interface FakeOptions {
  saveResult?: boolean | undefined;
  loadResult?: boolean | undefined;
}

function fakeRaw(options: FakeOptions = {}): FakeRaw {
  const state: { buffer: Uint8Array } = {
    buffer: new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3, 4]),
  };
  const fake = {
    setDeltaCalls: [] as SetDeltaCall[],
    saveCalls: { count: 0 },
    loadCalls: [] as Uint8Array[],
    get buffer() {
      return state.buffer;
    },
    set buffer(value: Uint8Array) {
      state.buffer = value;
    },
    save(): boolean {
      this.saveCalls.count++;
      return options.saveResult ?? true;
    },
    loadFromBuffer(data: Uint8Array): boolean {
      this.loadCalls.push(data.slice());
      if (options.loadResult === false) return false;
      state.buffer = data.slice();
      return true;
    },
    clearPendingWriteState(): void {},
    destroy(): void {
      this.destroyed = true;
    },
    destroyed: false,
    getFormat(): string {
      return "MP3";
    },
    getPairValidationKind(): number {
      return 2;
    },
    getTag() {
      return {} as never;
    },
    getAudioProperties() {
      return null;
    },
    getMP4Item(): string {
      return "";
    },
    setMP4Item(): boolean {
      return true;
    },
    removeMP4Item(): boolean {
      return true;
    },
    applyMP4AtomEdit(): boolean {
      return true;
    },
    applyMP4PropertyFields(): boolean {
      return true;
    },
    getMP4FreeformItems() {
      return [];
    },
    getMP4AtomEdits(): never[] {
      return [];
    },
    isMP4(): boolean {
      return false;
    },
    getProperties(): Record<string, string[]> {
      return { TITLE: ["Original"] };
    },
    getBasicSurface(): Record<string, string> {
      return { TITLE: "Original" };
    },
    getBuffer(): Uint8Array {
      return state.buffer.slice();
    },
    setDelta(delta: Record<string, string[]>): {
      ok: boolean;
      code: string;
      tag: string;
      key: string;
    } {
      this.setDeltaCalls.push({ delta });
      return { ok: true, code: "", tag: "", key: "" };
    },
  };
  return fake;
}

describe("the Embind render target commits the collected state", () => {
  it("applies the captured delta to THIS handle on save", () => {
    const live = fakeRaw();
    const handle = wrapEmbindHandle(live);
    handle.setProperty("title", "Changed");
    expect(
      live.setDeltaCalls,
      "the write is collected, not applied eagerly",
    ).toHaveLength(0);

    expect(handle.save()).toStrictEqual(true);
    expect(live.setDeltaCalls).toStrictEqual([
      { delta: { TITLE: ["Changed"] } },
    ]);
    expect(live.saveCalls.count).toStrictEqual(1);
  });

  it("a native failure keeps the collected state for the retry", () => {
    const live = fakeRaw({ saveResult: false });
    const handle = wrapEmbindHandle(live);
    handle.setProperty("title", "Changed");

    expect(handle.save()).toStrictEqual(false);
    expect(live.saveCalls.count).toStrictEqual(1);
    expect(
      handle.getProperty("title"),
      "the accepted write stays staged for a corrected retry",
    ).toStrictEqual("Changed");
  });
});

describe("committed adoption and invalidation", () => {
  it("adopting committed bytes settles the record; a later save sends no delta", () => {
    const live = fakeRaw();
    const handle = wrapEmbindHandle(live);
    handle.setProperty("title", "Committed");
    const saved = new Uint8Array([0x49, 0x44, 0x33, 9]);

    expect(handle.adoptCommitted(saved)).toStrictEqual(true);
    expect(live.loadCalls).toStrictEqual([saved]);
    expect([...live.buffer]).toStrictEqual([...saved]);
    expect(
      handle.getProperty("title"),
      "the adopted projection replaces the staged read",
    ).toStrictEqual("Original");

    expect(handle.save()).toStrictEqual(true);
    expect(
      live.setDeltaCalls,
      "the committed edit is not replayed",
    ).toStrictEqual([]);
  });

  it("a failed adoption invalidates the stale native reads", () => {
    const live = fakeRaw({ loadResult: false });
    const handle = wrapEmbindHandle(live);
    handle.setProperty("title", "Committed");

    expect(handle.adoptCommitted(new Uint8Array([1, 2, 3]))).toStrictEqual(
      false,
    );
    expect(
      () => handle.getProperties(),
      "the pre-commit native tag must not be served as current",
    ).toThrow(/reopen/);
    expect(
      handle.save(),
      "settlement still dropped the captured commits",
    ).toStrictEqual(true);
    expect(live.setDeltaCalls).toStrictEqual([]);
  });

  it("settlement drops exactly the captured record", () => {
    const live = fakeRaw();
    const handle = wrapEmbindHandle(live);
    handle.setProperty("title", "Committed");

    handle.settlePendingState();
    expect(handle.save()).toStrictEqual(true);
    expect(live.setDeltaCalls).toStrictEqual([]);
  });
});
