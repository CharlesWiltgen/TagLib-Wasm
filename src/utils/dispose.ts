/**
 * The name of the method that a `using` statement calls. Safari before 27 and other older
 * browsers have no `Symbol.dispose`. There, `using` statements lowered by a build tool,
 * ours included, look for `Symbol.for("Symbol.dispose")`. So a class must define its
 * method under this name, never under `Symbol.dispose` itself, which would then be the
 * property "undefined".
 */
export const dispose: typeof Symbol.dispose =
  Symbol.dispose ?? (Symbol.for("Symbol.dispose") as typeof Symbol.dispose);
