import { statSync } from "node:fs";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

/**
 * The files of one shard, so that all shards have about the same total size:
 * the largest file left goes to the shard with the least so far. The order in
 * which the files were found does not matter, because each CI job works out the
 * split by itself and together they must run every file once.
 */
export function evenShard<T extends { name: string; size: number }>(
  files: readonly T[],
  shard: { index: number; count: number },
): T[] {
  const shards = Array.from({ length: shard.count }, () => ({
    size: 0,
    files: [] as T[],
  }));
  const largestFirst = [...files].sort(
    (a, b) => b.size - a.size || (a.name < b.name ? -1 : 1),
  );
  for (const file of largestFirst) {
    const smallest = shards.reduce((a, b) => (b.size < a.size ? b : a));
    smallest.files.push(file);
    smallest.size += file.size;
  }
  return shards[shard.index - 1].files;
}

/**
 * Splits `vp test --shard` by file size. Vitest gives each shard the same number
 * of files, which left one CI job with twice the work of another. Size follows
 * the time a file takes well enough, and needs no list of times to keep.
 */
export class EvenSequencer extends BaseSequencer {
  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard, root } = this.ctx.config;
    if (!shard) return Promise.resolve(files);
    const sized = files.map((file) => ({
      file,
      name: file.moduleId.slice(root.length),
      size: statSync(file.moduleId).size,
    }));
    return Promise.resolve(evenShard(sized, shard).map(({ file }) => file));
  }
}
