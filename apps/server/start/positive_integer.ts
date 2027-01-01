/**
 * Parses an environment variable as a whole number above zero, returning the default when it is unset,
 * empty, or only whitespace, and throwing an Error that names the variable for anything else. Surrounding
 * spaces are ignored. Pure and env-free on purpose: `start/env.ts` uses it to validate the limit
 * variables, and framework-free modules such as `app/ice/ice_servers.ts` import it for TURN_TTL, so it
 * must never import the env or anything that boots the app — unit tests rely on importing those modules
 * without a server.
 */
export function parsePositiveInteger(name: string, raw: string | undefined, defaultValue: number): number {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') {
    return defaultValue;
  }
  const value = Number.parseInt(trimmed, 10);
  // Digits only, and a safe positive integer: this rejects a sign, a decimal point, or exponent/separator
  // characters ('+5', '1.5', '1e3', '10_000'), zero and negatives, and an overflow such as 2^53 and above
  // or a 309-digit string (which parses past Number.MAX_SAFE_INTEGER, losing integer precision).
  if (!/^[0-9]+$/.test(trimmed) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a whole number above 0.`);
  }
  return value;
}
