import { statSync } from 'node:fs';
import { join, posix } from 'node:path';

/**
 * Maps a request path to a file under the built front-end in `publicRoot`: the receiver at the root and
 * sender-web under `/send`. Reads the filesystem to tell a real file from an app route; the returned
 * `path` is absolute.
 *
 * The rules, in order:
 *  - a real regular file inside publicRoot is served as-is (percent-encoded names decoded);
 *  - a missing file under `/assets` or `/send/assets` is `null`, never an app page, so a stale client
 *    asking for a hashed script gets a 404 instead of HTML;
 *  - anything else is an app route and falls back to that app's index.html (`/send…` → send/index.html,
 *    otherwise index.html), or `null` when that index.html isn't present.
 *
 * `urlPath` is the URL path (no query), still percent-encoded; one that can't be decoded is `null` (the
 * live server answers those with 400 before this runs). `posix.normalize` of a rooted path collapses
 * `.`/`..` without climbing above `/`, so the result always stays inside publicRoot, and a NUL byte
 * makes statSync throw, which isRegularFile reports as "not a file".
 */
export type PublicFileType = {
  readonly path: string;
  readonly noCache: boolean;
};

/** The three files that must never be cached, as app-root-relative URL paths. */
const NO_CACHE_PATHS: ReadonlySet<string> = new Set(['/index.html', '/send/index.html', '/sw.js']);

const SENDER_PREFIX = '/send';

/** True for a sender-web path: exactly `/send` or anything below `/send/` (but not `/sendx`). */
function isSenderPath(logical: string): boolean {
  return logical === SENDER_PREFIX || logical.startsWith(`${SENDER_PREFIX}/`);
}

/** True for an app's hashed-asset area: `/assets`, `/send/assets`, or anything below either. */
function isAssetsPath(logical: string): boolean {
  return (
    logical === '/assets' ||
    logical.startsWith('/assets/') ||
    logical === '/send/assets' ||
    logical.startsWith('/send/assets/')
  );
}

/** True only when `path` is an existing regular file; a directory, a NUL byte, or any stat error is false. */
function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The chosen app's index.html, or `null` when that index.html isn't a regular file. */
function indexFor(publicRoot: string, sender: boolean): PublicFileType | null {
  const absolute = sender ? join(publicRoot, 'send', 'index.html') : join(publicRoot, 'index.html');
  if (!isRegularFile(absolute)) {
    return null;
  }
  return { path: absolute, noCache: true };
}

export function resolvePublicFile(publicRoot: string, urlPath: string): PublicFileType | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }

  const logical = posix.normalize(`/${decoded.replaceAll('\\', '/')}`);
  const absolute = join(publicRoot, logical);

  if (isRegularFile(absolute)) {
    return { path: absolute, noCache: NO_CACHE_PATHS.has(logical) };
  }
  if (isAssetsPath(logical)) {
    return null;
  }
  return indexFor(publicRoot, isSenderPath(logical));
}
