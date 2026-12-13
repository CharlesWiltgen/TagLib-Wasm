/**
 * The Embind commit boundary: a wrapped handle collects the caller's writes
 * and applies them to THIS handle at save. A native rejection leaves the
 * collected state staged and the destination untouched.
 *
 * These are unit tests over the wrapper boundary: the fakes record which
 * handle received the delta, so the apply target itself is the observable.
 */

import { describe, expect, it } from "vite-plus/test";
import { type EmbindFileHandle, wrapEmbindHandle } from "./embind-adapter.ts";

interface SetDeltaCall {
  readonly entries: readonly {
    key: string;
    values: string[];
    remove: boolean;
    tagSet?: true;
  }[];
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
    setDelta(
      entries: {
        key: string;
        values: string[];
        remove: boolean;
        tagSet?: true;
      }[],
    ): {
      ok: boolean;
      code: string;
      tag: string;
      key: string;
    } {
      this.setDeltaCalls.push({ entries });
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
      {
        entries: [{ key: "TITLE", values: ["Changed"], remove: false }],
      },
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
