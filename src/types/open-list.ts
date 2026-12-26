/**
 * A list that the library gives. Reading it gives `Item`, whose bytes are
 * `Uint8Array<ArrayBuffer>`; it also takes any `Given`, whose bytes may be any `Uint8Array`.
 * What you add is read back as `Item`, also if its bytes are on a `SharedArrayBuffer`.
 */
export interface OpenList<Item extends Given, Given> extends Array<Item> {
  push(...items: Given[]): number;
  unshift(...items: Given[]): number;
  splice(start: number, deleteCount?: number): Item[];
  splice(start: number, deleteCount: number, ...items: Given[]): Item[];
  fill(value: Given, start?: number, end?: number): this;
  concat(...items: ConcatArray<Item>[]): Item[];
  concat(...items: (Given | ConcatArray<Given>)[]): Given[];
  includes(item: Given, fromIndex?: number): boolean;
  indexOf(item: Given, fromIndex?: number): number;
  lastIndexOf(item: Given, fromIndex?: number): number;
}
