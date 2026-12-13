import {
  getFileSize,
  readFileData,
  readPartialFileData,
} from "../utils/file.ts";
import {
  metadataFitsInHeader,
  partialSaveEligible,
  trailerFitsInFooter,
} from "./metadata-extent.ts";

/** The editable windows of a partial load and the real file's layout. */
export type LoadedWindow = {
  head: Uint8Array;
  tail: Uint8Array;
  /** Real length of the leading window (end of the editable head). */
  headSize: number;
  /** Real offset where the trailing window begins (start of the tail). */
  tailStart: number;
  /** Real file length; the two windows are separated by an opaque gap. */
  totalSize: number;
};

/**
 * A load either holds the complete file (a buffer) or only its editable
 * windows. It is never a spliced image pretending to be the file.
 */
export type LoadResult =
  | { kind: "full"; data: Uint8Array }
  | { kind: "window"; window: LoadedWindow };

type LoadOptions = {
  partial: boolean;
  maxHeaderSize: number;
  maxFooterSize: number;
};

async function loadFull(
  input: string | ArrayBuffer | Uint8Array | File,
): Promise<LoadResult> {
  return { kind: "full", data: await readFileData(input) };
}

/** Partial load for a browser-style File: header + footer windows. */
async function loadPartialFile(
  input: File,
  opts: LoadOptions,
): Promise<LoadResult> {
  const headerSize = Math.min(opts.maxHeaderSize, input.size);
  const footerSize = Math.min(opts.maxFooterSize, input.size);

  if (input.size <= headerSize + footerSize) return loadFull(input);

  const head = new Uint8Array(await input.slice(0, headerSize).arrayBuffer());
  // Both gates must hold before the file is treated as a window: metadata that
  // ends inside the header, and a writer that never reaches through the gap.
  if (
    !metadataFitsInHeader(head, headerSize) ||
    !partialSaveEligible(head, headerSize)
  ) {
    return loadFull(input);
  }

  const tailStart = Math.max(0, input.size - footerSize);
  const tail = new Uint8Array(await input.slice(tailStart).arrayBuffer());
  // The header check says nothing about trailer metadata; an APE tag larger
  // than the footer window would be spliced so TagLib reads nothing at all.
  if (!trailerFitsInFooter(tail, footerSize)) return loadFull(input);

  return {
    kind: "window",
    window: {
      head,
      tail,
      headSize: headerSize,
      tailStart,
      totalSize: input.size,
    },
  };
}

/** Partial load for a path: one ranged read covering both windows. */
async function loadPartialPath(
  input: string,
  opts: LoadOptions,
): Promise<LoadResult> {
  const fileSize = await getFileSize(input);
  const headerSize = Math.min(opts.maxHeaderSize, fileSize);
  const footerSize = Math.min(opts.maxFooterSize, fileSize);
  if (fileSize > headerSize + footerSize) {
    const data = await readPartialFileData(input, headerSize, footerSize);
    const head = data.subarray(0, headerSize);
    const tail = data.subarray(headerSize);
    // A file whose metadata overruns the window (or whose writer cannot stay
    // inside it) costs one wasted partial read and is then loaded in full —
    // the alternative is handing TagLib a spliced image it silently misreads
    // (taglib-f5hp).
    if (
      metadataFitsInHeader(head, headerSize) &&
      partialSaveEligible(head, headerSize) &&
      trailerFitsInFooter(tail, footerSize)
    ) {
      return {
        kind: "window",
        window: {
          head,
          tail,
          headSize: headerSize,
          tailStart: fileSize - footerSize,
          totalSize: fileSize,
        },
      };
    }
  }
  return loadFull(input);
}

/**
 * Load audio data from various sources, with optional partial loading.
 * @internal Used by TagLib.open()
 */
export async function loadAudioData(
  input: string | ArrayBuffer | Uint8Array | File,
  opts: LoadOptions,
): Promise<LoadResult> {
  if (!opts.partial) return loadFull(input);
  if (typeof File !== "undefined" && input instanceof File) {
    return loadPartialFile(input, opts);
  }
  if (typeof input === "string") return loadPartialPath(input, opts);
  return loadFull(input);
}
