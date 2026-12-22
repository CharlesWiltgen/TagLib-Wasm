/**
 * Real-browser smoke for the built package.
 *
 * Local/pre-release only: CI uses the loader contract test and the Vite bundle
 * check. Open this page with agent-browser after `pnpm run smoke:browser`.
 */
import {
  applyCoverArt,
  applyTags,
  readCoverArt,
  readTags,
} from "../../dist/index.browser.js";

const FIXTURE = new URL(
  "../../tests/test-files/mp3/kiss-snippet.mp3",
  import.meta.url,
);

// 1x1 transparent PNG. TagLib stores the bytes and MIME; no decoding is needed.
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1u8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

const checks = [];

function check(name, condition, detail) {
  const ok = Boolean(condition);
  checks.push({ name, ok, detail });
  if (!ok) throw new Error(`${name}: ${detail}`);
}

async function run() {
  const result = document.getElementById("result");
  try {
    const fixture = new Uint8Array(await (await fetch(FIXTURE)).arrayBuffer());

    const before = await readTags(fixture);
    check("read fixture title", before.title?.[0] === "Kiss", before.title);

    const { bytes: tagged } = await applyTags(fixture, {
      title: "Browser Smoke",
      artist: "TagLib-Wasm",
    });
    const after = await readTags(tagged);
    check("write title", after.title?.[0] === "Browser Smoke", after.title);
    check("write artist", after.artist?.[0] === "TagLib-Wasm", after.artist);

    const withCover = await applyCoverArt(tagged, PNG, "image/png");
    const cover = await readCoverArt(withCover);
    check(
      "write/read cover art",
      cover instanceof Uint8Array && cover.length === PNG.length,
      cover?.length,
    );

    window.__taglibSmoke = { ok: true, checks };
    result.textContent = `PASS\n${checks
      .map((entry) => `✓ ${entry.name}`)
      .join("\n")}`;
    document.title = "PASS — TagLib-Wasm browser smoke";
  } catch (error) {
    window.__taglibSmoke = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      checks,
    };
    result.textContent = `FAIL\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
    document.title = "FAIL — TagLib-Wasm browser smoke";
  }
}

await run();
