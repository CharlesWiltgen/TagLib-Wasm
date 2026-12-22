import { invalidArgument } from "../errors/argument-error.ts";

/** `items` in groups of `concurrency`, each of which is worked on at the same time. */
export function inGroups<T>(items: readonly T[], concurrency = 4): T[][] {
  if (!(concurrency >= 1)) {
    throw invalidArgument(
      "concurrency",
      `The number of files at the same time is 1 or more: got ${concurrency}`,
    );
  }
  const size = Math.floor(concurrency);
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    groups.push(items.slice(i, i + size));
  }
  return groups;
}
