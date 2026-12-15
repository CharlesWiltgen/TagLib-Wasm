import {
  readFileAcquisition,
  readPartialFileAcquisition,
} from "../utils/file.ts";
import type { FileIdentity } from "../utils/file-identity.ts";
import {
  metadataFitsInHeader,
  partialGeometryAvailable,
  trailerFitsInFooter,
} from "./metadata-extent.ts";

/** The editable windows of a partial load and the real file's layout. */
export type LoadedWindow = {
  head: Uint8Array;
  tail: Uint8Array;
  /** Real file length; the two windows are separated by an opaque gap. */
  totalSize: number;
};

/**
 * A load either holds the complete file (a buffer) or only its editable
 * windows. The windows are exposed to native code with the real file length
 * and offsets, never as a spliced image pretending to be the file. For a path
 * load, `identity` is the generation of the descriptor the bytes came from.
 */
export type LoadResult =
  | {
      kind: "full";
      data: Uint8Array;
      identity: FileIdentity | undefined;
    }
  | {
      kind: "window";
      window: LoadedWindow;
      identity: FileIdentity | undefined;
    };

type LoadOptions = {
  partial: boolean;
  maxHeaderSize: number;
  maxFooterSize: number;
};

async function loadFull(
  input: string | ArrayBuffer | Uint8Array | File,
  expectedIdentity?: FileIdentity,
): Promise<LoadResult> {
  const acquired = await readFileAcquisition(input, expectedIdentity);
  return {
    kind: "full",
    data: acquired.data,
    identity: acquired.identity,
  };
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
  // Metadata must provably end inside the header window; otherwise the tag is
  // cut mid-structure and TagLib parses whatever the splice lands there.
  if (!metadataFitsInHeader(head, headerSize)) return loadFull(input);

  const tailStart = Math.max(0, input.size - footerSize);
  const tail = new Uint8Array(await input.slice(tailStart).arrayBuffer());
  // The middle is hidden from TagLib; a format whose windows do not establish
  // its geometry or trailers would report synthetic measurements, so read it
  // in full instead.
  if (!partialGeometryAvailable(head, tail, footerSize, input.size)) {
    return loadFull(input);
  }
  // The header check says nothing about trailer metadata; an APE tag larger
  // than the footer window would be spliced so TagLib reads nothing at all.
  if (!trailerFitsInFooter(tail, footerSize)) return loadFull(input);

  return {
    kind: "window",
    window: {
      head,
      tail,
      totalSize: input.size,
    },
    identity: undefined,
  };
}

/** Partial load for a path: one ranged read covering both windows. */
async function loadPartialPath(
  input: string,
  opts: LoadOptions,
  expectedIdentity?: FileIdentity,
): Promise<LoadResult> {
  const acquired = await readPartialFileAcquisition(
    input,
    opts.maxHeaderSize,
    opts.maxFooterSize,
    expectedIdentity,
  );
  const fileSize = acquired.fileSize;
  const headerSize = Math.min(opts.maxHeaderSize, fileSize);
  const footerSize = Math.min(opts.maxFooterSize, fileSize);
  if (fileSize <= headerSize + footerSize) {
    if (acquired.data.length >= fileSize) {
      return {
        kind: "full",
        data: acquired.data.subarray(0, fileSize),
        identity: acquired.identity,
      };
    }
    return loadFull(input, acquired.identity ?? expectedIdentity);
  }
  const head = acquired.data.subarray(0, headerSize);
  const tail = acquired.data.subarray(headerSize);
  // A file whose metadata overruns the window or whose windows do not
  // establish its geometry/trailers costs one wasted partial read and is then
  // loaded in full — the alternative is a window stream that silently
  // misreads it (taglib-f5hp).
  if (
    metadataFitsInHeader(head, headerSize) &&
    partialGeometryAvailable(head, tail, footerSize, fileSize) &&
    trailerFitsInFooter(tail, footerSize)
  ) {
    return {
      kind: "window",
      window: {
        head,
        tail,
        totalSize: fileSize,
      },
      identity: acquired.identity,
    };
  }
  return loadFull(input, acquired.identity ?? expectedIdentity);
}

/**
 * Load audio data from various sources, with optional partial loading.
 * @internal Used by TagLib.open()
 */
export async function loadAudioData(
  input: string | ArrayBuffer | Uint8Array | File,
  opts: LoadOptions,
  expectedIdentity?: FileIdentity,
): Promise<LoadResult> {
  if (!opts.partial) return loadFull(input, expectedIdentity);
  if (typeof File !== "undefined" && input instanceof File) {
    return loadPartialFile(input, opts);
  }
  if (typeof input === "string") {
    return loadPartialPath(input, opts, expectedIdentity);
  }
  return loadFull(input, expectedIdentity);
}
