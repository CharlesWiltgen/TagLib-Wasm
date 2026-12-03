#!/usr/bin/env node
/**
 * Static server for the agent-browser smoke.
 *
 * Serves the repository root so examples/browser/smoke.html can import
 * ../../dist/index.browser.js and fetch tests/test-files/*. Prints the URL.
 * This is a local/pre-release tool; CI does not run a browser.
 */
import { access, readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PORT = Number(process.env.PORT ?? 0);

for (const file of [
  "dist/index.browser.js",
  "dist/taglib-wrapper.js",
  "dist/taglib-web.wasm",
]) {
  try {
    await access(resolve(ROOT, file));
  } catch {
    console.error(`Missing ${file}. Build dist first: pnpm run build`);
    process.exit(1);
  }
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".png": "image/png",
};

const server = createServer(async (request, response) => {
  const pathname = decodeURIComponent(
    new URL(request.url, "http://127.0.0.1").pathname,
  );
  if (pathname === "/") {
    response.writeHead(302, { Location: "/examples/browser/smoke.html" });
    response.end();
    return;
  }

  const file = resolve(ROOT, `.${pathname}`);
  if (file !== ROOT && !file.startsWith(ROOT + sep)) {
    response.writeHead(403).end("forbidden");
    return;
  }

  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    response.writeHead(200, {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
      "Content-Length": info.size,
      "Cache-Control": "no-store",
    });
    response.end(await readFile(file));
  } catch {
    response.writeHead(404).end("not found");
  }
});

server.listen(PORT, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : PORT;
  console.log(
    `TagLib-Wasm browser smoke: http://127.0.0.1:${port}/examples/browser/smoke.html`,
  );
});
