import type { TagLib } from "../taglib.ts";

/** The start of the one instance, kept as a promise: calls made meanwhile share it. */
let started: Promise<TagLib> | undefined;
let bufferModeEnabled = false;

export function setBufferMode(enabled: boolean): void {
  bufferModeEnabled = enabled;
  started = undefined;
}

async function start(bufferMode: boolean): Promise<TagLib> {
  const { TagLib } = await import("../taglib.ts");
  return TagLib.initialize(
    bufferMode ? { forceWasmType: "emscripten" } : undefined,
  );
}

export function getTagLib(): Promise<TagLib> {
  if (started !== undefined) return started;
  const starting = start(bufferModeEnabled);
  started = starting;
  starting.catch(() => {
    if (started === starting) started = undefined;
  });
  return starting;
}
