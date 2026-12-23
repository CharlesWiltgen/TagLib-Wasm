/**
 * Cross-platform path utilities that work in Deno, Node, Bun, and browsers
 * without depending on @std/path or node:path.
 *
 * This module is the single home for platform-aware path grammar: separator
 * detection, splitting, joining, basename, and host-path conversion. POSIX
 * treats `\` as a filename byte; Windows accepts both separators and drive
 * prefixes. Binding a relative spelling to an absolute path lives in
 * `utils/file.ts`, which uses these helpers.
 */

/** The platform-dependent path context; injectable so Windows shapes are testable. */
export type PathPlatform = {
  readonly windows: boolean;
  readonly cwd?: string;
};

/** Whether the host path grammar is Windows (drive letters, backslashes). */
export function isWindowsPlatform(): boolean {
  const g = globalThis as {
    Deno?: { build?: { os?: string } };
    process?: { platform?: string };
  };
  if (g.Deno !== undefined) return g.Deno.build?.os === "windows";
  return g.process?.platform === "win32";
}

function windowsOf(platform?: PathPlatform): boolean {
  return platform?.windows ?? isWindowsPlatform();
}

/** The last index of a separator in host grammar (POSIX: `/` only). */
function lastSeparatorIndex(path: string, windows: boolean): number {
  if (!windows) return path.lastIndexOf("/");
  return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
}

/**
 * Split a host path into its parent directory and leaf name using the host's
 * separators. `parent` is "" when the path has no directory component,
 * "/" or "C:\" at a root, and otherwise the directory spelling without its
 * trailing separator.
 */
export function splitHostPath(
  path: string,
  platform?: PathPlatform,
): { readonly parent: string; readonly leaf: string } {
  const windows = windowsOf(platform);
  const slash = lastSeparatorIndex(path, windows);
  if (slash < 0) return { parent: "", leaf: path };
  if (slash === 0) return { parent: path.slice(0, 1), leaf: path.slice(1) };
  let parent = path.slice(0, slash);
  if (windows && /^[A-Za-z]:$/.test(parent)) parent = path.slice(0, slash + 1);
  return { parent, leaf: path.slice(slash + 1) };
}

/**
 * Join a parent directory (which may be "", "." or a root ending in a
 * separator) with one leaf using the host's separator style. On POSIX a
 * parent ending in `\` is still a directory NAME, so a `/` is added.
 */
export function joinHostPath(
  parent: string,
  leaf: string,
  platform?: PathPlatform,
): string {
  if (leaf === "") return parent;
  if (parent === "") return leaf;
  const windows = windowsOf(platform);
  if (windows) {
    if (parent.endsWith("\\") || parent.endsWith("/"))
      return `${parent}${leaf}`;
    const separator = parent.includes("\\")
      ? "\\"
      : parent.includes("/")
        ? "/"
        : "\\";
    return `${parent}${separator}${leaf}`;
  }
  if (parent.endsWith("/")) return `${parent}${leaf}`;
  return `${parent}/${leaf}`;
}

/**
 * Convert a file:// URL to an OS filesystem path.
 * On Windows, url.pathname returns "/C:/path" — this strips the leading slash.
 */
export function fileUrlToPath(url: URL): string {
  const p = decodeURIComponent(url.pathname);
  // Windows: pathname starts with /C: or /c: — strip the leading /
  if (/^\/[A-Za-z]:/.test(p)) return p.slice(1);
  return p;
}

/** Extract the filename from a path using the host's separators. */
export function basename(path: string, platform?: PathPlatform): string {
  const i = lastSeparatorIndex(path, windowsOf(platform));
  return i === -1 ? path : path.slice(i + 1);
}

/**
 * Join a caller-visible display path with a "/" (the spelling the public API
 * has always returned). The host grammar decides only whether the parent
 * already ends in a separator: on POSIX a trailing "\" is a filename byte.
 */
export function joinDisplayPath(
  parent: string,
  leaf: string,
  platform?: PathPlatform,
): string {
  if (parent === "") return leaf;
  const endsWithSeparator =
    parent.endsWith("/") || (windowsOf(platform) && parent.endsWith("\\"));
  return endsWithSeparator ? `${parent}${leaf}` : `${parent}/${leaf}`;
}

/** Join path segments with the host-appropriate separator. */
export function joinPath(...segments: string[]): string {
  const parts = segments.filter(Boolean);
  if (!windowsOf()) return parts.join("/").replaceAll(/\/+/g, "/");
  let out = "";
  for (const part of parts) {
    const normalized = part.replaceAll("/", "\\");
    if (out === "") {
      out = normalized;
      continue;
    }
    out = joinHostPath(out, normalized.replace(/^[\\/]+/, ""));
  }
  return out;
}

/**
 * The host path behind a WASI path, given the preopen map the guest was started
 * with (`WasiHostLoaderConfig.preopens`): the inverse of the virtual-path
 * mapping the host resolves `path_open` through, and the only way host-side code
 * can read the same file the guest reads. On Windows the map is the drive list
 * (`{"/C": "C:\\"}`), so `/C/music/a.mp3` is `C:\music\a.mp3`; on POSIX it is
 * the identity (`{"/": "/"}`).
 *
 * Returns undefined for a path no preopen covers — the guest cannot open that
 * path either, so there is nothing on the host side to read.
 */
export function hostPathForPreopens(
  wasiPath: string,
  preopens: Record<string, string>,
): string | undefined {
  let best:
    | { realPath: string; rest: string; prefixLength: number }
    | undefined;
  for (const [virtualPath, realPath] of Object.entries(preopens)) {
    let prefixEnd = virtualPath.length;
    while (prefixEnd > 0 && virtualPath.charAt(prefixEnd - 1) === "/") {
      prefixEnd--;
    }
    const prefix = virtualPath.slice(0, prefixEnd);
    if (wasiPath === prefix) {
      return realPath;
    }
    if (!wasiPath.startsWith(`${prefix}/`)) continue;
    // The longest virtual prefix wins, so a preopen nested inside another (a
    // root plus one directory) cannot be shadowed by the shorter of the two.
    if (best && prefix.length <= best.prefixLength) continue;
    best = {
      realPath,
      rest: wasiPath.slice(prefix.length + 1),
      prefixLength: prefix.length,
    };
  }
  if (!best) return undefined;
  return joinPath(best.realPath, best.rest);
}
