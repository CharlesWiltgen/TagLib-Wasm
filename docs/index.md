---
layout: home

hero:
  name: TagLib-Wasm
  text: Universal Audio Metadata
  tagline: TagLib compiled to WebAssembly with TypeScript bindings for universal audio metadata handling
  actions:
    - theme: brand
      text: Get Started
      link: /guide/
    - theme: alt
      text: API Reference
      link: /api/

features:
  - title: Universal Compatibility
    details: Works with Node.js, Bun, Deno, web browsers, and Cloudflare Workers
  - title: TypeScript First
    details: Complete type definitions and a modern async API
  - title: Every Common Format
    details: Supports MP3, FLAC, MP4/M4A, OGG, WAV and many more formats via TagLib
  - title: Format Abstraction
    details: Automatic tag mapping handles format-specific differences transparently
  - title: Self-Contained Wasm
    details: TagLib ships in the package — no native modules or system libraries
  - title: Battle-Tested
    details: Built on TagLib, the de-facto standard for audio metadata since 2002
---

## Quick Example

```typescript
import { applyTagsToFile, readTags } from "taglib-wasm/simple";

// Read tags - just one function call!
const tags = await readTags("song.mp3");
console.log(tags.title?.[0], tags.artist?.[0], tags.album?.[0]);

// Update tags in-place - even simpler!
await applyTagsToFile("song.mp3", {
  title: "New Title",
  artist: "New Artist",
  album: "New Album",
});
```

## Installation

::: code-group

```bash [Node.js]
npm install taglib-wasm
```

```bash [Bun]
bun add taglib-wasm
```

```typescript [Deno]
import { TagLib } from "npm:taglib-wasm";
```

```html [Browser]
<!-- Use a bundler like Vite, Webpack, or Parcel -->
<script type="module">
  import { TagLib } from "taglib-wasm";
</script>
```

```typescript [Cloudflare Workers]
// npm install taglib-wasm
// Wrangler compiles taglib-web.wasm at upload time
import taglibWasm from "taglib-wasm/taglib-web.wasm";
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize({ wasmModule: taglibWasm });
```

:::

## Why TagLib-Wasm?

The JavaScript/TypeScript ecosystem lacked a robust, universal solution for
reading and writing audio metadata across all popular formats. Existing
solutions were either:

- **Limited to specific formats** (e.g., MP3-only)
- **Platform-specific** (requiring native dependencies)
- **Incomplete** (missing write support or advanced features)
- **Unmaintained** (dormant projects)

TagLib-Wasm solves these problems by bringing TagLib, the industry-standard C++
audio metadata library, to JavaScript via WebAssembly.
