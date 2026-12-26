function bytesFromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function titleOf(taglib, bytes) {
  const file = await taglib.open(bytes);
  try {
    return file.tag().title;
  } finally {
    file.dispose();
  }
}

/**
 * A Worker that answers with the title of the test file, or the error, for each way to read it.
 * @param {Record<string, (bytes: Uint8Array) => Promise<string>>} ways
 */
export const titlesWorker = (ways) => ({
  async fetch(_request, env) {
    const bytes = bytesFromBase64(env.FIXTURE_B64);
    const titles = {};
    for (const [way, read] of Object.entries(ways)) {
      try {
        titles[way] = await read(bytes);
      } catch (error) {
        titles[way] = String(error);
      }
    }
    return Response.json(titles);
  },
});
