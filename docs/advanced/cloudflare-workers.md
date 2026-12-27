# Cloudflare Workers

The Full API and the Simple API of `taglib-wasm` work on Cloudflare Workers as they do on every
other platform, with the same import paths. A Worker has no file system, so the functions that
take a path need the file's bytes instead, and there is no Folder API.

## Overview

Cloudflare Workers provide a serverless execution environment on Cloudflare's
global edge network. With TagLib-Wasm, you can process audio metadata without
managing servers.

## Installation

```bash
npm install taglib-wasm
```

## Basic Setup

There is nothing to set up for Wasm: `taglib-wasm` and `taglib-wasm/simple` bring their Wasm file
with them, and Wrangler compiles it when it uploads the Worker.

### 1. Create a Worker

```typescript
// src/index.ts
import { readProperties, readTags } from "taglib-wasm/simple";

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Audio Metadata Service");
    }

    try {
      const audioData = new Uint8Array(await request.arrayBuffer());
      const tags = await readTags(audioData);
      const properties = await readProperties(audioData);

      return Response.json({
        title: tags.title,
        artist: tags.artist,
        album: tags.album,
        duration: properties?.duration,
      });
    } catch (error) {
      return Response.json(
        { error: (error as Error).message },
        { status: 500 },
      );
    }
  },
};
```

### 2. Configure Wrangler

```toml
# wrangler.toml
name = "audio-metadata-service"
main = "src/index.ts"
compatibility_date = "2026-06-01"
```

TagLib-Wasm does not need the `nodejs_compat` flag, but SvelteKit's `vite dev` does: it uses Node.js
to load any Wasm file. The flag does no harm. Version 2 of Cloudflare's Vite plugin
reads `cloudflare.config.ts` instead of this file.

### 3. Try it and deploy

```bash
# Test locally
wrangler dev

wrangler deploy
```

## Use the full API

`TagLib.initialize()` needs no options. Start it once, and keep it for the requests that follow:

```typescript
import { TagLib } from "taglib-wasm";

let taglib: Awaited<ReturnType<typeof TagLib.initialize>> | null = null;

export default {
  async fetch(request: Request): Promise<Response> {
    taglib ??= await TagLib.initialize();

    using file = await taglib.open(new Uint8Array(await request.arrayBuffer()));
    return Response.json({
      title: file.tag().title,
      artist: file.tag().artist,
      duration: file.audioProperties()?.duration,
    });
  },
};
```

## How the Wasm file is loaded

Workerd rejects runtime Wasm compilation (`Wasm code generation disallowed by
embedder`) and code generation from strings (`eval` / `new Function`). In a Worker,
the package's `workerd` export condition therefore selects files that import
`taglib-web.wasm` as a module. It is compiled when the Worker is uploaded. Do not fetch or
instantiate the Wasm bytes inside a Worker.

Your build tool must know that condition, and must be able to import a Wasm file. Wrangler,
Cloudflare's Vite plugin and Cloudflare's Vitest integration do both, and so does Nitro 3.
Nitro 2 needs its Wasm support switched on, and so does Nuxt, under `nitro` in its configuration:

```typescript
// nitro.config.ts
export default defineNitroConfig({
  preset: "cloudflare_module",
  experimental: { wasm: true },
});
```

Without it, the build stops with `Unexpected character '\0'` in `taglib-web.wasm`. That also
happens in an app that uses TagLib-Wasm only in the browser, when a component or composable that
is rendered on the server imports it.

The Wasm file is then part of the Worker, also if the Worker never starts TagLib-Wasm. One that
needs only the pure functions can import them from `taglib-wasm/rating` or
`taglib-wasm/disc-folder`, which bring no Wasm.

### Give the Wasm module yourself

Before 3.0.3 a Worker had to import the Wasm file itself, and only the Full API worked. That still
works, and it is the way for a tool that does not know the `workerd` condition:

```typescript
import taglibWasm from "taglib-wasm/taglib-web.wasm";
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize({ wasmModule: taglibWasm });
```

TypeScript needs a type for such an import:

```typescript
// src/wasm.d.ts
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
```

## Writing Tags

```typescript
import { applyTags } from "taglib-wasm/simple";

async function handleEdit(request: Request): Promise<Response> {
  const audioData = new Uint8Array(await request.arrayBuffer());

  const { bytes } = await applyTags(audioData, {
    title: "New Title",
    artist: "New Artist",
  });

  return new Response(bytes, {
    headers: { "content-type": "application/octet-stream" },
  });
}
```

## Batch Processing

Process multiple files in a single request:

```typescript
import { readProperties, readTags } from "taglib-wasm/simple";

interface BatchRequest {
  files: Array<{
    name: string;
    data: string; // base64 encoded
  }>;
}

async function handleBatch(request: Request): Promise<Response> {
  const { files } = (await request.json()) as BatchRequest;

  const results = await Promise.all(
    files.map(async (file) => {
      try {
        const audioData = Uint8Array.from(atob(file.data), (c) =>
          c.charCodeAt(0),
        );
        const tags = await readTags(audioData);
        const properties = await readProperties(audioData);
        return {
          name: file.name,
          title: tags.title,
          artist: tags.artist,
          duration: properties?.duration,
        };
      } catch (error) {
        return { name: file.name, error: (error as Error).message };
      }
    }),
  );

  return Response.json(results);
}
```

## Workers Environment Limits

- **Memory**: 128MB limit per request
- **CPU Time**: 50ms (free) or 30s (paid) per request
- **Request Size**: 100MB maximum

## Testing

```bash
# Start local dev server
wrangler dev

# Test with curl
curl -X POST http://localhost:8787 \
  --data-binary @test.mp3 \
  --header "Content-Type: application/octet-stream"
```

## Resources

- [Cloudflare Workers Documentation](https://developers.cloudflare.com/workers/)
- [Wrangler CLI Reference](https://developers.cloudflare.com/workers/cli-wrangler/)
