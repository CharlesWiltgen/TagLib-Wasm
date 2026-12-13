/**
 * Shared whole-file-or-splice decision for the PlatformIO providers
 * (taglib-xhie split).
 */

/** Bytes copied per read by {@link copyRangeToTarget}. */
const RANGE_COPY_CHUNK = 1024 * 1024;

/**
 * Copy `[start, end)` of a source into an already-open destination, in bounded
 * chunks. Used to publish a partial save around the source's opaque middle
 * without materializing a second copy of the file.
 *
 * `read` fills a view at the next position and reports how many bytes it got
 * (0/null at EOF); `write` appends the whole view. A short source read is an
 * error: publishing fewer bytes than the verified layout promised would leave
 * a truncated file behind the atomic rename.
 */
export async function copyRangeToTarget(
  read: (position: number, buffer: Uint8Array) => Promise<number | null>,
  write: (data: Uint8Array) => Promise<void>,
  start: number,
  end: number,
): Promise<void> {
  const buffer = new Uint8Array(RANGE_COPY_CHUNK);
  let position = start;
  while (position < end) {
    const want = Math.min(buffer.length, end - position);
    const got = await read(position, buffer.subarray(0, want));
    if (got === null || got <= 0) {
      throw new Error(
        `unexpected end of source at byte ${position} (expected ${end - position} more)`,
      );
    }
    await write(buffer.subarray(0, got));
    position += got;
  }
}

export async function readFullFile(
  readFile: (path: string) => Promise<Uint8Array>,
  path: string,
  headerSize: number,
  footerSize: number,
  fileSize: number,
): Promise<Uint8Array | undefined> {
  const actualHeader = Math.min(headerSize, fileSize);
  const actualFooter = Math.min(footerSize, fileSize);
  const footerStart = Math.max(0, fileSize - actualFooter);
  if (footerStart > actualHeader) return undefined;
  return (await readFile(path)).slice(0, fileSize);
}
