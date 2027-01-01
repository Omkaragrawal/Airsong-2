import { networkKey } from '@airsong/protocol';

/**
 * The rate-limit key for a client: its network — an IPv6 address collapses to its /64 and an IPv4-mapped
 * IPv6 address to the IPv4 inside it — or the raw value when the address is not an IP, so the limit still
 * applies. Shared by the sender creation limit and the receiver failed-lookup limit so both key a client
 * the same way; never copy this fallback.
 */
export function clientNetworkKey(ip: string): string {
  try {
    return networkKey(ip);
  } catch {
    // Only a non-IP address throws; fall back to the raw value so the limit still applies to it.
    return ip;
  }
}
