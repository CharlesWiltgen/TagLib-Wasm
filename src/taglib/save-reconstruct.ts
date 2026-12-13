/**
 * Source materialization and destination I/O for the save commit coordinator
 * (architecture change 2, taglib-kabx.2). The render itself lives in
 * `save-commit.ts`: this module only turns one committed baseline into bytes
 * and commits bytes to a destination path.
 */

import { readFileData } from "../utils/file.ts";
import { writeFileData } from "../utils/write.ts";
import type { CommittedSource } from "./save-commit.ts";

/**
 * Read the committed baseline into bytes. `onBaseline` receives the exact
 * pre-attempt source bytes before any destination write, letting an in-place
 * save preserve them as the independently recoverable baseline a failed
 * generic I/O write must not take from the caller (plan §B3.7).
 */
export async function materializeSource(
  source: CommittedSource,
  onBaseline?: (bytes: Uint8Array) => void,
): Promise<Uint8Array> {
  const data = await readFileData(source);
  onBaseline?.(data);
  return data;
}

/** Commit the rendered bytes to the destination path. */
export async function commitDestination(
  targetPath: string,
  data: Uint8Array,
): Promise<void> {
  await writeFileData(targetPath, data);
}
