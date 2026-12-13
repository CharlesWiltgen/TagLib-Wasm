/**
 * The Embind save model (plan §B3.4): a collected delta is committed on a
 * fresh working handle derived from the pre-attempt baseline, never on the
 * editing handle's live file. A native failure leaves the live handle, its
 * bytes and its staged reads intact; a post-commit adoption failure reports
 * without leaving the committed edits replayable.
 *
 * These are unit tests over the wrapper boundary: the fakes record which handle
 * received the delta, so the apply target itself is the observable.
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

function setup(options?: { liveLoadResult?: boolean }) {
  const live = fakeRaw({ loadResult: options?.liveLoadResult });
  const workings: FakeRaw[] = [];
  const handle = wrapEmbindHandle(live, {
    createRaw: () => {
      const working = fakeRaw();
      workings.push(working);
      return working;
    },
  });
  return { live, workings, handle };
}

describe("the Embind save applies to a working baseline", () => {
  it("commits the collected delta on a fresh handle, never the live one", () => {
    const { live, workings, handle } = setup();
    handle.setProperty("title", "Changed");

    expect(
      live.setDeltaCalls,
      "the write is collected, not applied eagerly",
    ).toHaveLength(0);
    expect(handle.save()).toStrictEqual(true);

    expect(
      live.setDeltaCalls,
      "the live file never receives the delta",
    ).toHaveLength(0);
    expect(workings).toHaveLength(1);
    expect(workings[0]?.setDeltaCalls).toStrictEqual([
      { delta: { TITLE: ["Changed"] } },
    ]);
    expect(live.loadCalls, "the committed bytes are adopted").toHaveLength(1);
    expect([...live.buffer]).toStrictEqual([0x49, 0x44, 0x33, 1, 2, 3, 4]);
  });

  it("a native failure leaves the handle, its bytes and its staged reads intact", () => {
    const live = fakeRaw();
    const workings: FakeRaw[] = [];
    let failNext = true;
    const handle = wrapEmbindHandle(live, {
      createRaw: () => {
        const working = fakeRaw({ saveResult: !failNext });
        workings.push(working);
        return working;
      },
    });
    handle.setProperty("title", "Changed");
    failNext = true;

    expect(handle.save()).toStrictEqual(false);
    expect(live.setDeltaCalls).toHaveLength(0);
    expect(live.saveCalls.count).toStrictEqual(0);
    expect(live.loadCalls, "a failed commit adopts nothing").toHaveLength(0);
    expect(
      handle.getProperty("title"),
      "the accepted operation is retained for a corrected retry",
    ).toStrictEqual("Changed");

    failNext = false;
    expect(handle.save()).toStrictEqual(true);
    expect(live.loadCalls).toHaveLength(1);
  });

  it("a post-commit adoption failure reports and settles the staged state", () => {
    const adoption: FakeOptions = { loadResult: false };
    const live = fakeRaw(adoption);
    const workings: FakeRaw[] = [];
    const handle = wrapEmbindHandle(live, {
      createRaw: () => {
        const working = fakeRaw();
        workings.push(working);
        return working;
      },
    });
    handle.setProperty("title", "Committed");

    expect(() => handle.save()).toThrow(/reload|committed/i);
    expect(
      workings[0]?.saveCalls.count,
      "the destination committed",
    ).toStrictEqual(1);
    expect(
      handle.getProperty("title"),
      "the staged record settled after the commit",
    ).toStrictEqual("Original");

    // A retry sends no delta: the committed edit is not replayed.
    adoption.loadResult = true;
    live.buffer = new Uint8Array([0x49, 0x44, 0x33, 9]);
    expect(handle.save()).toStrictEqual(true);
    expect(workings[1]?.setDeltaCalls).toStrictEqual([]);
  });
});
