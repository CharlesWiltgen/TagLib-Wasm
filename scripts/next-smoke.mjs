#!/usr/bin/env node
/**
 * Next.js smoke: install the built package in a new app, build it as the docs
 * say with Turbopack and with webpack, and read a tag in a route handler.
 *
 * Next.js resolves each `new URL("…", import.meta.url)` in the package when it
 * builds, also one that only Deno runs, and stops at a file that is missing.
 * `check-dist-resolution.mjs` finds the plain form; Turbopack also follows a
 * constant, which only a build shows (taglib-bm7m).
 *
 * The versions are exact, so that a new Next.js cannot stop a release.
 *
 * Usage: node scripts/next-smoke.mjs
 * Requires: a built dist/, and the network to install Next.js.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const app = mkdtempSync(join(tmpdir(), "taglib-next-"));
const run = (command, args, cwd = app) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });

const FILES = {
  "package.json": '{ "private": true }',
  "app/layout.jsx": `export default function Layout({ children }) {
  return <html><body>{children}</body></html>;
}`,
  "app/page.jsx": `"use client";
import { useState } from "react";
import { readTags } from "taglib-wasm/simple";
export default function Page() {
  const [title, setTitle] = useState("");
  const read = async (event) =>
    setTitle((await readTags(event.target.files[0])).title?.[0]);
  return <><input type="file" onChange={read} /><p>{title}</p></>;
}`,
  "app/title/route.js": `import { TagLib } from "taglib-wasm";
import { readTags } from "taglib-wasm/simple";
export async function POST(request) {
  const bytes = new Uint8Array(await request.arrayBuffer());
  const taglib = await TagLib.initialize();
  const file = await taglib.open(bytes);
  const full = file.tag().title;
  file.dispose();
  return Response.json({ full, simple: (await readTags(bytes)).title });
}`,
};

/** The title the built app reads from an uploaded file, by each entry point. */
async function titles(next) {
  const server = spawn(process.execPath, [next, "start", "-p", "0"], {
    cwd: app,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const limit = setTimeout(() => server.kill(), 60_000);
  try {
    let output = "";
    let url;
    for await (const chunk of server.stdout) {
      output += chunk;
      url = output.match(/http:\/\/localhost:\d+/)?.[0];
      if (url && output.includes("Ready")) break;
    }
    assert(url, `next start gave no address: ${output}`);
    const response = await fetch(`${url}/title`, {
      method: "POST",
      body: readFileSync(join(root, "tests/test-files/mp3/kiss-snippet.mp3")),
      signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json();
  } finally {
    clearTimeout(limit);
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, "exit");
    }
  }
}

try {
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(join(app, path, ".."), { recursive: true });
    writeFileSync(join(app, path), text);
  }
  const [{ filename }] = JSON.parse(
    run(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", app],
      root,
    ),
  );
  run("npm", [
    "install",
    "--no-audit",
    "--no-fund",
    "next@16.5.3",
    "react@19.3.1",
    "react-dom@19.3.1",
    `./${filename}`,
  ]);
  const next = join(app, "node_modules/next/dist/bin/next");
  const configurations = {
    "--turbopack": {},
    "--webpack": { serverExternalPackages: ["taglib-wasm"] },
  };
  for (const [bundler, config] of Object.entries(configurations)) {
    writeFileSync(
      join(app, "next.config.mjs"),
      `export default ${JSON.stringify(config)};`,
    );
    run(process.execPath, [next, "build", bundler]);
    assert.deepEqual(await titles(next), { full: "Kiss", simple: ["Kiss"] });
    console.log(`Next.js ${bundler.slice(2)}: OK`);
  }
} finally {
  rmSync(app, { recursive: true, force: true });
}
