/**
 * Shared whole-file-or-splice decision for the PlatformIO providers
 * (taglib-xhie split).
 */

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
