/**
 * Byte helpers shared by the metadata-extent container walkers (taglib-saq6
 * split).
 */

/** Big-endian 32-bit read; callers must have bounds-checked `offset`. */
export function be32(b: Uint8Array, offset: number): number {
  return (
    ((b[offset] << 24) |
      (b[offset + 1] << 16) |
      (b[offset + 2] << 8) |
      b[offset + 3]) >>>
    0
  );
}

export function startsWith(bytes: Uint8Array, magic: string, at = 0): boolean {
  if (bytes.length < at + magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[at + i] !== magic.codePointAt(i)) return false;
  }
  return true;
}
