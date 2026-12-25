/** The packets of an Ogg file with one stream. */
export function oggPackets(bytes: Uint8Array): Buffer[] {
  const packets: Buffer[] = [];
  let parts: Uint8Array[] = [];
  for (let page = 0; page < bytes.length;) {
    const sizes = bytes.subarray(page + 27, page + 27 + bytes[page + 26]);
    let at = page + 27 + sizes.length;
    for (const size of sizes) {
      parts.push(bytes.subarray(at, at + size));
      at += size;
      if (size < 255) {
        packets.push(Buffer.concat(parts));
        parts = [];
      }
    }
    page = at;
  }
  return packets;
}

/** The checksum of an Ogg page that has zeros in its place. */
function checksum(page: Uint8Array): number {
  let sum = 0;
  for (const byte of page) {
    sum ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      sum = (sum << 1) ^ (sum < 0 ? 0x04c11db7 : 0);
    }
  }
  return sum >>> 0;
}

/** Set the flag that only the first page of a stream should have. */
export function markAsFirst(page: Buffer): void {
  page[5] |= 2;
  page.writeUInt32LE(0, 22);
  page.writeUInt32LE(checksum(page), 22);
}

/** Pages of one stream with these packets, a new page for each. */
export function oggPages(packets: Uint8Array[], serial: number): Buffer[] {
  const pages: Buffer[] = [];
  const mostOnPage = 255 * 255;
  packets.forEach((packet, index) => {
    for (let at = 0; at <= packet.length; at += mostOnPage) {
      const data = packet.subarray(at, at + mostOnPage);
      const isLast = data.length < mostOnPage;
      const sizes = new Uint8Array(
        Math.floor(data.length / 255) + (isLast ? 1 : 0),
      ).fill(255);
      if (isLast) sizes[sizes.length - 1] = data.length % 255;
      const head = Buffer.alloc(27);
      head.write("OggS");
      head[5] =
        (at > 0 ? 1 : 0) |
        (pages.length === 0 ? 2 : 0) |
        (isLast && index === packets.length - 1 ? 4 : 0);
      head.writeUInt32LE(serial, 14);
      head.writeUInt32LE(pages.length, 18);
      head[26] = sizes.length;
      const page = Buffer.concat([head, sizes, data]);
      page.writeUInt32LE(checksum(page), 22);
      pages.push(page);
    }
  });
  return pages;
}

/** The stream and number of each page, and whether its checksum is right. */
export function oggPageHeads(bytes: Uint8Array) {
  const heads: { stream: number; number: number; isIntact: boolean }[] = [];
  for (let at = 0; at < bytes.length;) {
    const sizes = bytes.subarray(at + 27, at + 27 + bytes[at + 26]);
    const end = sizes.reduce((sum, size) => sum + size, at + 27 + sizes.length);
    const page = Buffer.from(bytes.subarray(at, end));
    const stated = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    heads.push({
      stream: page.readUInt32LE(14),
      number: page.readUInt32LE(18),
      isIntact: checksum(page) === stated,
    });
    at = end;
  }
  return heads;
}
