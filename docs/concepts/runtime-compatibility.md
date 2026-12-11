# Runtime Compatibility

`taglib-wasm` is designed to work seamlessly across all major JavaScript
runtimes. This document outlines the specific features and considerations for
each runtime.

## 🟢 Supported Runtimes

### ✅ Node.js 24.23.0+

- **Status**: Fully supported
- **Installation**: `npm install taglib-wasm`
- **Features**:
  - Mature ecosystem
  - Extensive package support
  - Good Wasm performance
- **File Loading**: `fs.readFile()` or `fs.promises.readFile()`

```typescript
import { TagLib } from "taglib-wasm";
import { readFile } from "fs/promises";

const taglib = await TagLib.initialize();
const audioData = await readFile("song.mp3");
using file = await taglib.open(audioData);
```

### ✅ Bun 1.0+

- **Status**: Fully supported
- **Installation**: `bun add taglib-wasm`
- **Features**:
  - Native TypeScript support
  - Fast startup and execution
  - Excellent Wasm performance
  - Node.js compatibility
- **File Loading**: `Bun.file().arrayBuffer()`

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
const audioData = await Bun.file("song.mp3").arrayBuffer();
using file = await taglib.open(new Uint8Array(audioData));
```

### ✅ Deno 2.0+

- **Status**: Fully supported via npm specifier
- **Installation**: `import { TagLib } from "npm:taglib-wasm"`
- **Features**:
  - Native TypeScript support
  - Built-in Web APIs
  - Excellent Wasm performance
  - Security sandbox
- **File Loading**: `Deno.readFile()`

```typescript
import { TagLib } from "npm:taglib-wasm";

const taglib = await TagLib.initialize();
const audioData = await Deno.readFile("song.mp3");
using file = await taglib.open(audioData);
```

### ✅ Browsers (Chrome 95+, Firefox 100+, Safari 15.2+)

- **Status**: Fully supported
- **Installation**: Via CDN or bundler
- **Features**:
  - Wide compatibility
  - Web APIs
  - Service Worker support
- **File Loading**: `File API`, `fetch()`, or `FileReader`

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();

// From file input
const fileInput = document.querySelector(
  'input[type="file"]',
) as HTMLInputElement;
const file = fileInput.files![0];
const audioData = new Uint8Array(await file.arrayBuffer());
using tagFile = await taglib.open(audioData);

// From fetch
const response = await fetch("song.mp3");
const audioDataFromFetch = new Uint8Array(await response.arrayBuffer());
using tagFileFromFetch = await taglib.open(audioDataFromFetch);
```

### ✅ Cloudflare Workers

- **Status**: Fully supported
- **Installation**: `npm install taglib-wasm`
- **Features**:
  - Edge computing
  - Automatic scaling
  - Global deployment
  - KV/R2/D1 integration
- **File Loading**: Request body or fetch from storage
- **Documentation**: See
  [Cloudflare Workers Guide](/advanced/cloudflare-workers)

```typescript
import taglibWasm from "taglib-wasm/taglib-web.wasm";
import { TagLib } from "taglib-wasm";

export default {
  async fetch(request: Request): Promise<Response> {
    const taglib = await TagLib.initialize({ wasmModule: taglibWasm });
    const audioData = new Uint8Array(await request.arrayBuffer());
    using file = await taglib.open(audioData);

    // Process metadata...

    return new Response(JSON.stringify(metadata));
  },
};
```

## 🔄 WebAssembly Runtime Selection

TagLib-Wasm includes two WebAssembly implementations and automatically selects
the optimal one for your environment:

| Environment            | Implementation | Reason                                                                 |
| ---------------------- | -------------- | ---------------------------------------------------------------------- |
| **Node.js 24 LTS**     | WASI           | Add `--experimental-wasm-exnref` for WASI; auto-fallback to Emscripten |
| **Node.js 25+**        | WASI           | Native filesystem, exnref supported natively                           |
| **Bun**                | WASI           | Native filesystem via node:fs provider                                 |
| **Deno**               | WASI           | Native filesystem, best performance                                    |
| **Browsers**           | Emscripten     | Required for web compatibility                                         |
| **Cloudflare Workers** | Emscripten     | WASI not available                                                     |

### Checking the Active Implementation

The runtime is selected automatically based on your environment. No manual
checking is needed -- TagLib-Wasm always picks the optimal implementation.

### Performance Benefits

WASI mode provides:

- **Seek-based file access** — a path open reads tags from disk instead of
  loading the whole file
- **Native memory management** with RAII patterns
- **Similar binary size** to the Emscripten build; the difference is the
  binding layer, not the TagLib core

### Advanced: Manual Override

In rare cases, you may want to force a specific implementation:

```typescript
// Force Emscripten mode (in-memory I/O, works everywhere)
const taglib = await TagLib.initialize({ forceWasmType: "emscripten" });
```

`forceWasmType` lets you choose the specific Wasm backend (`"wasi"` or
`"emscripten"`).

::: tip Most users never need to configure this. The automatic selection
provides optimal performance for each environment. The WASI backend uses
path-based filesystem I/O on Node.js/Bun/Deno, reading only metadata headers
instead of loading entire files into memory. :::

## 🔧 Runtime-Specific Features

### Memory Management

All runtimes use the same memory management approach:

- Emscripten's `allocate()` for JS/Wasm data transfer
- Automatic garbage collection for JavaScript objects
- Use `using` statements for automatic C++ object disposal (or `dispose()` as
  fallback)

### File System Access

Each runtime has different file system capabilities:

| Runtime     | File System                 | Security | Best For                  |
| ----------- | --------------------------- | -------- | ------------------------- |
| **Node.js** | Full access                 | Medium   | Server-side, classic apps |
| **Bun**     | Full access                 | Medium   | Server-side, build tools  |
| **Deno**    | Sandboxed, permission-based | High     | Server-side, CLI tools    |
| **Browser** | Limited (File API only)     | High     | Client-side, web apps     |
| **Workers** | None (Request/KV/R2 only)   | High     | Edge computing, APIs      |

### Performance Characteristics

| Runtime     | Startup   | Wasm Performance | Memory Usage | TypeScript |
| ----------- | --------- | ---------------- | ------------ | ---------- |
| **Node.js** | Medium    | Good             | Medium       | Via loader |
| **Bun**     | Very Fast | Excellent        | Low          | Native     |
| **Deno**    | Fast      | Excellent        | Medium       | Native     |
| **Browser** | Fast      | Good             | Medium       | Via build  |
| **Workers** | Very Fast | Excellent        | Low          | Native     |

## 📦 Installation Matrix

| Runtime     | Package Manager | Command                                                                     |
| ----------- | --------------- | --------------------------------------------------------------------------- |
| **Node.js** | npm             | `npm install taglib-wasm`                                                   |
| **Node.js** | yarn            | `yarn add taglib-wasm`                                                      |
| **Node.js** | pnpm            | `pnpm add taglib-wasm`                                                      |
| **Bun**     | bun             | `bun add taglib-wasm`                                                       |
| **Deno**    | jsr / npm       | `import { TagLib } from "jsr:@charlesw/taglib-wasm"` (or `npm:taglib-wasm`) |
| **Workers** | npm             | `npm install taglib-wasm`                                                   |
| **Browser** | CDN             | `<script type="module" src="...">`                                          |

## 🧪 Testing Across Runtimes

The project includes comprehensive tests that run on all supported runtimes:

```bash
# Every installed runtime (Node, Bun, Deno × both wasm backends)
pnpm run test:cross-runtime

# Deno-gated tests (requires Deno)
pnpm run test:deno

# Full Vitest suite (Node)
pnpm test

# Test in browser
# Open examples/browser/index.html
```

## 🚧 Known Limitations

### General Limitations

- **File writing**: A buffer or `File` handle saves in memory — write
  `getFileBuffer()` to disk, or use `saveToFile()`. A WASI path open rewrites
  the file in place.
- **Large files**: A WASI path open seeks and stays small; a full buffer load
  grows with the file. A `File` is windowed by default.
- **Thread Safety**: Single-threaded execution (JavaScript limitation)

### Runtime-Specific Limitations

#### Node.js

- Requires Node.js 24.23.0 or higher (the Node 24 LTS release)
- Node.js 24 LTS: add `--experimental-wasm-exnref` for optimal WASI performance
  (auto-falls back to Emscripten with a warning if omitted)
- Node.js 25+: WASI works natively, no flag needed
- Requires TypeScript loader for direct .ts execution

#### Bun

- Relatively new runtime, ecosystem still developing
- Some npm packages may have compatibility issues

#### Deno

- Requires `--allow-read` permission for file access
- Some Node.js modules may not be compatible
- **Offline Support**: Compiled binaries can embed WASM for offline usage (see
  [Deno Compile Guide](#deno-compiled-binaries))

#### Browser

- No direct file system access (security limitation)
- Wasm files must be served with correct MIME type
- May require additional build configuration

#### Cloudflare Workers

- 128MB memory limit per request
- 50ms CPU time (free tier) or 30s (paid tier)
- No file system access
- Request/response size limited to 100MB

## 🎯 Deno Compiled Binaries {#deno-compiled-binaries}

TagLib-Wasm includes special support for creating offline-capable Deno compiled
binaries:

### Automatic Offline Support

```typescript
import { initializeForDenoCompile } from "taglib-wasm";

// Automatically uses embedded WASM in compiled binaries
// Falls back to the package's Wasm in development
const taglib = await initializeForDenoCompile();
```

### Manual WASM Embedding

1. **Prepare the WASM file:**

   ```typescript
   import { prepareWasmForEmbedding } from "taglib-wasm";
   await prepareWasmForEmbedding("./taglib.wasm");
   ```

2. **Initialize with embedded WASM:**

   ```typescript
   import { TagLib } from "taglib-wasm";

   const wasmBinary = await Deno.readFile("./taglib.wasm");
   const taglib = await TagLib.initialize({ wasmBinary });
   ```

3. **Compile with embedded assets:**
   ```bash
   deno compile --allow-read --include taglib.wasm your-app.ts
   ```

### Benefits

- ✅ No network access required
- ✅ Single executable file
- ✅ Faster startup (no WASM fetch)
- ✅ Works in air-gapped environments

### Example

See the complete example in
[`examples/deno/offline-compile.ts`](https://github.com/CharlesWiltgen/TagLib-Wasm/blob/main/examples/deno/offline-compile.ts).

## 💡 Best Practices

### Universal Code

Write code that works across all runtimes:

```typescript
// Good: Runtime-agnostic
import { TagLib } from "taglib-wasm";
const taglib = await TagLib.initialize();

// Avoid: Runtime-specific APIs in shared code
// const audioData = await Deno.readFile("file.mp3"); // Deno only
// const audioData = await Bun.file("file.mp3").arrayBuffer(); // Bun only
```

### Error Handling

Account for different runtime capabilities:

```typescript
async function loadAudioFile(path: string): Promise<Uint8Array> {
  // Runtime detection
  if (typeof Deno !== "undefined") {
    return await Deno.readFile(path);
  } else if (typeof Bun !== "undefined") {
    return new Uint8Array(await Bun.file(path).arrayBuffer());
  } else {
    // Node.js or browser
    const fs = await import("fs/promises");
    return await fs.readFile(path);
  }
}
```

### Configuration

Initialization takes no runtime-specific tuning — the same
`await TagLib.initialize()` call works across every runtime, and `taglib-wasm`
manages Wasm memory automatically. To force a specific Wasm backend in the rare
case you need to (`"wasi"` or `"emscripten"`), pass `forceWasmType`.

```typescript
const taglib = await TagLib.initialize();
```

## 📚 Additional Resources

- [Deno Manual](https://deno.land/manual)
- [Bun Documentation](https://bun.sh/docs)
- [Node.js Documentation](https://nodejs.org/docs)
- [MDN Web APIs](https://developer.mozilla.org/en-US/docs/Web/API)

---

This universal compatibility ensures `taglib-wasm` can be used in any modern
JavaScript environment, from servers to browsers to edge computing platforms.
