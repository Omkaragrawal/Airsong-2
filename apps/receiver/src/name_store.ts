import { NAME_MAX_LENGTH } from '@airsong/protocol';

const STORAGE_KEY = 'airsong.name';

// Fallback when storage is unavailable (private mode, disabled, or a failed write): the latest
// value is kept in memory so it still survives within the session.
let inMemoryName = '';

/** The display name the viewer last used, or '' if none. Falls back to the in-memory value. */
export function loadName(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? inMemoryName;
  } catch {
    return inMemoryName;
  }
}

/** Persists the display name, truncated to the protocol's maximum. Best-effort. */
export function saveName(name: string): void {
  // Truncate by code point (not UTF-16 unit) to match nameSchema's `[...name].length` count and
  // avoid cutting a surrogate pair in half.
  const trimmed = [...name.trim()].slice(0, NAME_MAX_LENGTH).join('');
  inMemoryName = trimmed;
  try {
    if (trimmed.length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, trimmed);
    }
  } catch {
    // Private mode / storage disabled / quota: the in-memory fallback keeps the value this session.
  }
}
