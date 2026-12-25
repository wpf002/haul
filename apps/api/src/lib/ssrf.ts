import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { isBlockedAddress, isPrivateHost } from '@haul/recipe-parser';
import { Agent, fetch as undiciFetch } from 'undici';

export class BlockedAddressError extends Error {
  readonly code = 'EHAULBLOCKED';
  constructor() {
    super('Host resolves to a private address');
  }
}

/**
 * Resolve the host and refuse private, loopback, link-local and CGNAT addresses.
 * Gives a clear error before any connection. The connection itself is pinned by
 * publicOnlyFetch, so a DNS answer that changes between here and the fetch can't
 * slip a private address through.
 */
export async function assertPublicUrl(raw: string): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Only http(s) URLs are allowed');
  if (u.username || u.password) throw new Error('Credentials in URL are not allowed');
  if (u.port && !['80', '443', ''].includes(u.port)) throw new Error('Port not allowed');
  if (isPrivateHost(u.hostname)) throw new Error('Host not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  for (const a of addrs) if (isBlockedAddress(a.address)) throw new BlockedAddressError();
  return u;
}

/**
 * DNS lookup for outbound sockets that fails when any answer is a blocked address.
 * The socket connects to an address this function returned, so there is no gap
 * between the check and the connection. IP literals skip lookup, so callers must
 * still check the hostname with isPrivateHost (fetchRecipe does, on every hop).
 */
export const publicOnlyLookup = ((hostname: string, options: { all?: boolean; family?: number } | undefined, callback: (...args: unknown[]) => void) => {
  dnsLookup(hostname, { family: options?.family ?? 0, all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err);
    if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address))) return callback(new BlockedAddressError());
    if (options?.all) return callback(null, addresses);
    return callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}) as unknown as LookupFunction;

const agent = new Agent({ connect: { lookup: publicOnlyLookup, timeout: 10_000 } });

/** fetch() that can only connect to public addresses. Use it for every user-supplied URL. */
export const publicOnlyFetch = ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
  undiciFetch(input, { ...init, dispatcher: agent })) as unknown as typeof fetch;
