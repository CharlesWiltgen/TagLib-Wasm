# Installation

## Package Managers

::: code-group

```bash [Node.js]
npm install taglib-wasm
```

```bash [Bun]
bun add taglib-wasm
```

```typescript [Deno]
// From JSR (Deno-native)
import { TagLib } from "jsr:@charlesw/taglib-wasm";
// Or from npm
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
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
```

:::

> **Note:** Deno can install from JSR (`jsr:@charlesw/taglib-wasm`) or from npm
> (`npm:taglib-wasm`) — both channels are published for every release.

Cloudflare Workers cannot compile Wasm at runtime, so there the package imports its
Wasm file as a module, which Wrangler compiles at upload. See the
[Workers guide](/advanced/cloudflare-workers).

### Runtime Requirements

**Requirements:** Node.js v24.24.0 or higher (the Node 24 LTS line), Bun 1.2.10 or higher, or Deno 2.4.0 or higher. The type definitions need TypeScript 5.7 or higher.

These versions of Node.js, Bun and Deno use the WASI backend without any flag.

Older versions of Node.js are not blocked, but the tests do not run on them. TagLib-Wasm starts on
Node.js 22.3.0 or higher, and in the 20 line on Node.js 20.16.0 or higher. On such a version:

- Where the WASI backend cannot run, the Emscripten backend takes over. It reads whole files into
  memory, and refuses files over 2 GiB.
- The `using` keyword of the examples may need TypeScript or a build tool. In plain JavaScript,
  call `dispose()` instead.

#### Running TypeScript

```bash
# Option 1: Node's built-in TypeScript support (native since v23.6)
node your-script.ts

# Option 2: TypeScript loader (recommended)
npm install --save-dev tsx
node --import tsx your-script.ts
```

#### JavaScript (no extra tooling)

```javascript
// The NPM package includes pre-compiled JavaScript
import { TagLib } from "taglib-wasm";
import { applyTags, readTags } from "taglib-wasm/simple";

// No loader or flag needed — same API as TypeScript
const taglib = await TagLib.initialize();
const tags = await readTags("song.mp3");
```

## Runtime Requirements

### Memory Requirements

Each backend declares its memory limits at build time, and the declaration is
fixed — there is no runtime knob to raise it:

- **WASI backend** (Node.js, Bun, Deno): 16 MiB initial, 2 GiB maximum. The
  module declares `--initial-memory=16777216` and `--max-memory=2147483648`
  (`build/build-wasi.sh`).
- **Emscripten backend** (plain Node.js, browsers, Web Workers, Cloudflare
  Workers): memory growth enabled with a 4 GiB ceiling
  (`-s ALLOW_MEMORY_GROWTH=1 -s MAXIMUM_MEMORY=4GB`, `build/build-wasm.sh`).
- **Cloudflare Workers**: the platform caps memory at 128 MB per request, which
  you will reach long before either Wasm ceiling.

### Browser Compatibility

Requires a modern browser:

- WebAssembly support
- ES2020 features
- `async`/`await` support

Tested on:

- Chrome 95+
- Firefox 100+
- Safari 15.2+
- Edge 95+

## TypeScript Configuration

For TypeScript projects, TagLib-Wasm includes complete type definitions. They need
TypeScript 5.7 or higher:

```json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2020", "DOM"]
  }
}
```

### Telling TypeScript About the `browser` Condition

Three entries ship two builds each: the barrel (`taglib-wasm`),
`taglib-wasm/simple`, and `taglib-wasm/web` resolve a `browser` export
condition, so a browser-targeted bundler gets a different — smaller,
browser-safe — file.
TypeScript resolves that condition only when it is asked to:

```json
{
  "compilerOptions": {
    "moduleResolution": "bundler",
    "customConditions": ["browser"]
  }
}
```

Without `customConditions`, TypeScript reads the Node declarations while the
bundler ships the browser build. An import that cannot work in a browser —
`scanFolder` from `taglib-wasm`, which walks a filesystem — then compiles
cleanly and fails later, in the bundler. With the condition set, TypeScript uses
`dist/index.browser.d.ts` and the same import is a compile error naming the
missing export (`TS2305`). The pure helpers that do run in a browser
(`groupAlbums`, `discFolderInfo`, `bwf`) still compile from the barrel.

### Bundler Interop

esbuild, Vite and webpack need no settings. Rollup needs
`nodeResolve({ browser: true, exportConditions: ["browser", "default"] })` for a browser.

## Import Paths

| Import                    | Exports                                                                                   | Where it runs                                                                                                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `taglib-wasm`             | The barrel: Full API, Folder API, ratings, chapters, `bwf`, `groupAlbums`                 | Any runtime, resolving the `browser` condition (`workerd` in Cloudflare Workers) — in a browser build the filesystem exports (`scanFolder`, `findDuplicates`, …) are absent, which is a compile error naming the export rather than a bundler error |
| `taglib-wasm/simple`      | Simple API: `readTags`, `applyTagsToFile`, batch reads/writes, cover art, media checksums | Any runtime, resolving the `browser` condition (`workerd` in Cloudflare Workers)                                                                                                                                                                    |
| `taglib-wasm/folder`      | The filesystem Folder API: `scanFolder`, `findDuplicates`, `exportFolderMetadata`         | Node.js / Bun / Deno only. The entry is non-browser by design (no `browser` condition), so a browser-targeted build fails loudly                                                                                                                    |
| `taglib-wasm/disc-folder` | `groupAlbums`, `discFolderInfo` — pure functions over a scan result                       | Any runtime, browsers included (pure JavaScript)                                                                                                                                                                                                    |
| `taglib-wasm/web`         | Browser media helpers: `pictureToDataURL`, `dataURLToPicture`, canvas and file helpers    | Any runtime; the `browser` condition resolves an Emscripten-only build that pulls `taglib-web.wasm` alone                                                                                                                                           |
| `taglib-wasm/rating`      | `RatingUtils` conversions                                                                 | Any runtime (pure JavaScript)                                                                                                                                                                                                                       |

Import only the subpath you need. Importing the barrel does not pull in the
Folder or Web API — on Node.js, Bun and Deno every bundler tree-shakes to leaf
granularity (the pre-bundled browser entries do not shake to a leaf; the README
section has the numbers). The README has the
[bundle sizes](https://github.com/CharlesWiltgen/TagLib-Wasm#bundle-size-and-tree-shaking).

## Verification

Verify your installation:

```typescript
import { TagLib } from "taglib-wasm";

const taglib = await TagLib.initialize();
console.log("TagLib-Wasm initialized successfully!");
```

## Next Steps

- Continue to [Quick Start](./quick-start.md) to write your first code
- See [Runtime Compatibility](/concepts/runtime-compatibility) for
  platform-specific details
