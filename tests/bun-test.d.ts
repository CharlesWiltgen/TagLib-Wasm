/**
 * Typing shim for the Bun test runner (taglib-pcl3).
 *
 * `tests/bun-integration.test.ts` runs under `bun test`, but the lint project
 * has only `@types/node`, so `bun:test` resolved to an error type and every
 * `expect()` call cascaded into `no-unsafe-*` warnings. Bun's runner is
 * Jest-compatible, so the Vitest signatures model the subset the file uses
 * without adding a runtime dependency.
 */
declare module "bun:test" {
  export const describe: typeof import("vite-plus/test").describe;
  export const expect: typeof import("vite-plus/test").expect;
  export const it: typeof import("vite-plus/test").it;
}
