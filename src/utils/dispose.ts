/**
 * The name of the method that a `using` statement calls. Safari before 27 and other older
 * browsers have no `Symbol.dispose`. There, `using` statements lowered by a build tool,
 * ours included, look for `Symbol.for("Symbol.dispose")`. So a class must define its
 * method under this name, never under `Symbol.dispose` itself, which would then be the
 * property "undefined".
 */
export const dispose: typeof Symbol.dispose =
  Symbol.dispose ?? (Symbol.for("Symbol.dispose") as typeof Symbol.dispose);

/**
 * `object`, for a `using` statement too where an app has added its own `Symbol.dispose`
 * since: a polyfill in the body of a module runs after all imports. Everything that is
 * disposed of passes through here when it is made.
 */
export function disposable<T extends Disposable>(object: T): T {
  const now = Symbol.dispose ?? dispose;
  if (now !== dispose) {
    Object.defineProperty(object, now, { value: () => object[dispose]() });
  }
  return object;
}
