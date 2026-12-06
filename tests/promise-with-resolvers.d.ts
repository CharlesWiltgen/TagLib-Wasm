/**
 * The lint project infers the build tsconfig's ES2022 lib for test files,
 * while tsconfig.check widens tests to ESNext for `Promise.withResolvers`
 * (ES2024). Declaring the member here keeps type-aware lint and tsc in
 * agreement without widening the build's compatibility floor.
 */
declare global {
  interface PromiseConstructor {
    withResolvers<T>(): {
      promise: Promise<T>;
      resolve: (value: T | PromiseLike<T>) => void;
      reject: (reason?: unknown) => void;
    };
  }
}

export {};
