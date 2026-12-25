export type RouteType = { name: 'home' } | { name: 'player'; code: string };

const PLAYER_PATTERN = /^\/r\/([^/]+)\/?$/;

/** Maps a pathname to a route. `/r/:code` is the player; everything else (incl. a malformed code) is home. */
export function parseRoute(pathname: string): RouteType {
  const raw = PLAYER_PATTERN.exec(pathname)?.[1];
  if (raw !== undefined && raw.length > 0) {
    try {
      return { name: 'player', code: decodeURIComponent(raw) };
    } catch {
      // Malformed percent-encoding (e.g. /r/%E0%A4%A) makes decodeURIComponent throw: fall back to home.
      return { name: 'home' };
    }
  }
  return { name: 'home' };
}

/** Pushes a new path and notifies listeners (History API; no router library). */
export function navigate(path: string): void {
  window.history.pushState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function onNavigate(handler: () => void): () => void {
  window.addEventListener('popstate', handler);
  return (): void => {
    window.removeEventListener('popstate', handler);
  };
}

/** The local-mode access code, read from the URL fragment `#k=CODE`. */
export function codeFromHash(): string | null {
  const hash = window.location.hash.replace(/^#/, '');
  return new URLSearchParams(hash).get('k');
}
