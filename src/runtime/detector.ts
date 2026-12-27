export type RuntimeEnvironment =
  | "deno-wasi"
  | "node-wasi"
  | "bun-wasi"
  | "browser"
  | "node-emscripten"
  | "worker"
  | "cloudflare";

export type WasmBinaryType = "wasi" | "emscripten";

export interface RuntimeDetectionResult {
  environment: RuntimeEnvironment;
  wasmType: WasmBinaryType;
  supportsFilesystem: boolean;
  supportsStreaming: boolean;
  performanceTier: 1 | 2 | 3;
}

/**
 * The pure per-environment backend configuration. `detectRuntime()` is the
 * only sniffer in the codebase; every downstream decision (backend choice,
 * PlatformIO creation, WASI availability) derives from this table so it can
 * be exercised with synthetic environments instead of real runtimes
 * (taglib-2b4).
 */
export interface EnvironmentProfile {
  wasmType: WasmBinaryType;
  supportsFilesystem: boolean;
  supportsStreaming: boolean;
  performanceTier: 1 | 2 | 3;
}

const ENVIRONMENT_PROFILES: Record<RuntimeEnvironment, EnvironmentProfile> = {
  "deno-wasi": {
    wasmType: "wasi",
    supportsFilesystem: true,
    supportsStreaming: true,
    performanceTier: 1,
  },
  "node-wasi": {
    wasmType: "wasi",
    supportsFilesystem: true,
    supportsStreaming: true,
    performanceTier: 1,
  },
  "bun-wasi": {
    wasmType: "wasi",
    supportsFilesystem: true,
    supportsStreaming: true,
    performanceTier: 1,
  },
  browser: {
    wasmType: "emscripten",
    supportsFilesystem: false,
    supportsStreaming: true,
    performanceTier: 2,
  },
  worker: {
    wasmType: "emscripten",
    supportsFilesystem: false,
    supportsStreaming: true,
    performanceTier: 2,
  },
  cloudflare: {
    wasmType: "emscripten",
    supportsFilesystem: false,
    supportsStreaming: false,
    performanceTier: 3,
  },
  "node-emscripten": {
    wasmType: "emscripten",
    supportsFilesystem: true,
    supportsStreaming: true,
    performanceTier: 3,
  },
};

/** Pure environment -> backend configuration lookup (taglib-2b4). */
export function environmentProfile(
  env: RuntimeEnvironment,
): EnvironmentProfile {
  return ENVIRONMENT_PROFILES[env];
}

const g = globalThis as Record<string, unknown>;

/**
 * The oldest version of each runtime that can run taglib-wasm. For Node.js it is
 * the first with `process.getBuiltinModule`, older than the version the docs
 * recommend and the tests run on: not tested is no reason to refuse to start.
 */
export const MIN_VERSIONS = {
  "Node.js": "22.3.0",
  Bun: "1.2.10",
  Deno: "2.4.0",
} as const;

/** Node.js 20 got `process.getBuiltinModule` in a later release, and 21 never. */
export const MIN_NODE_20 = "20.16.0";

export type RuntimeName = keyof typeof MIN_VERSIONS;

export interface RuntimeVersion {
  runtime: RuntimeName;
  version: string;
}

function isOlder(version: string, minimum: string): boolean {
  const parts = version.split(".").map((part) => Number.parseInt(part, 10));
  const least = minimum.split(".").map(Number);
  const at = least.findIndex((part, i) => parts[i] !== part);
  return at >= 0 && parts[at] < least[at];
}

/**
 * Why taglib-wasm does not start on the version that `current` states, or
 * undefined where it does.
 */
export function checkRuntimeVersion(
  current: RuntimeVersion | undefined,
): string | undefined {
  if (!current) return undefined;
  const { runtime, version } = current;
  const minimum = MIN_VERSIONS[runtime];
  if (!isOlder(version, minimum)) return undefined;
  if (
    runtime === "Node.js" &&
    version.startsWith("20.") &&
    !isOlder(version, MIN_NODE_20)
  ) {
    return undefined;
  }
  return (
    `${runtime} v${minimum} or higher is required. ` +
    `Current version: v${version}`
  );
}

function hasWASISupport(): boolean {
  if (g.Deno !== undefined) return true;
  if (g.process !== undefined && (g.process as any).versions?.node) {
    const [major] = (g.process as any).versions.node.split(".").map(Number);
    return major >= 16;
  }
  return false;
}

function isBrowser(): boolean {
  return g.window !== undefined && g.document !== undefined;
}

function isWebWorker(): boolean {
  return (
    g.WorkerGlobalScope !== undefined &&
    g.self !== undefined &&
    g.self instanceof (g.WorkerGlobalScope as any)
  );
}

function isCloudflareWorker(): boolean {
  return (
    g.caches !== undefined &&
    g.Request !== undefined &&
    typeof g.addEventListener === "function" &&
    g.Deno === undefined &&
    g.process === undefined
  );
}

// Must check before Node — Bun sets process.versions.node
function isBun(): boolean {
  return g.Bun !== undefined;
}

function isNode(): boolean {
  return (
    g.process !== undefined && (g.process as any).versions?.node !== undefined
  );
}

/** Shared Deno-runtime check — do not hand-roll `typeof Deno` tests (taglib-rfr). */
export function isDeno(): boolean {
  return g.Deno !== undefined;
}

export function detectRuntime(): RuntimeDetectionResult {
  if (isDeno() && hasWASISupport()) {
    return { environment: "deno-wasi", ...environmentProfile("deno-wasi") };
  }

  if (isBun()) {
    return { environment: "bun-wasi", ...environmentProfile("bun-wasi") };
  }

  if (isNode() && hasWASISupport()) {
    return { environment: "node-wasi", ...environmentProfile("node-wasi") };
  }

  if (isBrowser()) {
    return { environment: "browser", ...environmentProfile("browser") };
  }

  if (isWebWorker()) {
    return { environment: "worker", ...environmentProfile("worker") };
  }

  if (isCloudflareWorker()) {
    return { environment: "cloudflare", ...environmentProfile("cloudflare") };
  }

  if (isNode()) {
    return {
      environment: "node-emscripten",
      ...environmentProfile("node-emscripten"),
    };
  }

  // Unknown embedder: report as browser-shaped but at the slowest tier —
  // the profile table cannot express this variant of "browser", so override.
  return {
    environment: "browser",
    ...environmentProfile("browser"),
    performanceTier: 3,
  };
}

/**
 * The version of the current runtime, or undefined where it states none, as a
 * browser. Bun and Deno also state the Node.js version they imitate, which says
 * nothing about what they support.
 */
export function runtimeVersion(): RuntimeVersion | undefined {
  const { Bun, Deno, process } = globalThis as {
    Bun?: { version?: unknown };
    Deno?: { version?: { deno?: unknown } };
    process?: { versions?: { node?: unknown } };
  };
  const stated = (
    runtime: RuntimeName,
    version: unknown,
  ): RuntimeVersion | undefined =>
    typeof version === "string" ? { runtime, version } : undefined;
  switch (detectRuntime().environment) {
    case "deno-wasi":
      return stated("Deno", Deno?.version?.deno);
    case "bun-wasi":
      return stated("Bun", Bun?.version);
    default:
      return stated("Node.js", process?.versions?.node);
  }
}

const EXNREF_PROBE = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00, // Wasm header
  0x06,
  0x06, // Global section, 6 bytes
  0x01, // 1 global
  0x69,
  0x00, // exnref, const
  0xd0,
  0x69,
  0x0b, // ref.null exnref, end
]);

/**
 * Detect whether the runtime supports the Wasm `exnref` type.
 * Uses `WebAssembly.validate()` with a minimal probe module — synchronous and zero-cost.
 */
export function supportsExnref(): boolean {
  try {
    return WebAssembly.validate(EXNREF_PROBE);
  } catch {
    return false;
  }
}

/** @internal Exported for unit tests (tests/runtime-detector-unit.test.ts). */
export function getEnvironmentDescription(env: RuntimeEnvironment): string {
  switch (env) {
    case "deno-wasi":
      return "Deno with WASI (optimal filesystem performance)";
    case "node-wasi":
      return "Node.js with WASI (high performance)";
    case "bun-wasi":
      return "Bun with WASI (Bun-native file I/O)";
    case "browser":
      return "Browser with Emscripten (web compatibility)";
    case "worker":
      return "Web Worker with Emscripten";
    case "cloudflare":
      return "Cloudflare Workers (limited streaming)";
    case "node-emscripten":
      return "Node.js with Emscripten (fallback mode)";
    default:
      return "Unknown environment";
  }
}

/** @internal Exported for unit tests (tests/runtime-detector-unit.test.ts). */
export function canLoadWasmType(
  wasmType: WasmBinaryType,
  env: RuntimeEnvironment = detectRuntime().environment,
): boolean {
  if (wasmType === "wasi") {
    return environmentProfile(env).wasmType === "wasi";
  }
  return true;
}
