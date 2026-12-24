declare module "taglib-wrapper" {
  /** Its memory, and the functions of src/capi/taglib_live_wasi.cpp with a `_` before each name. */
  export interface TagLibModule {
    wasmMemory: WebAssembly.Memory;
    [key: string]: any;
  }

  export interface TagLibModuleOptions {
    locateFile?: (filename: string) => string;
    wasmBinary?: Uint8Array | ArrayBuffer;
    [key: string]: any;
  }

  export default function createTagLibModule(
    options?: TagLibModuleOptions
  ): Promise<TagLibModule>;
}

// For ES module imports
declare const createTagLibModule: (
  options?: any
) => Promise<any>;

export default createTagLibModule;
