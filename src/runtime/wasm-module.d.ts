// A Wasm file that is compiled before the program runs (`*.workerd.ts`, `*.unwasm.ts`).

declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

declare module "*.wasm?module" {
  const module: WebAssembly.Module;
  export default module;
}
