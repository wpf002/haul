import { BlockList, isIP } from 'node:net';
import type { ParsedRecipe } from '@haul/core';
import { parse as parseHtml } from 'node-html-parser';
import { extractFromPageText } from './fallback';
import { parseIngredientLine } from './line';

export { parseIngredientLine } from './line';
export { parseRecipeText } from './text';
export { ClaudeRecipeExtractor, extractFromPageText, htmlToText, type RecipeExtractor } from './fallback';

type Json = unknown;

function isRecipeNode(node: Record<string, unknown>): boolean {
  const t = node['@type'];
  if (typeof t === 'string') return t === 'Recipe' || t.endsWith('/Recipe');
  if (Array.isArray(t)) return t.some((x) => x === 'Recipe');
  return false;
}

/** Walk any JSON-LD shape (@graph, arrays, nested mainEntity) for a Recipe node. */
export function findRecipeNode(data: Json, depth = 0): Record<string, unknown> | null {
  if (depth > 8 || data === null || typeof data !== 'object') return null;
  if (Array.isArray(data)) {
    for (const item of data) {
      const hit = findRecipeNode(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const obj = data as Record<string, unknown>;
  if (isRecipeNode(obj)) return obj;
  for (const key of ['@graph', 'mainEntity', 'mainEntityOfPage', 'itemListElement', 'item']) {
    if (key in obj) {
      const hit = findRecipeNode(obj[key], depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export function parseServings(yieldValue: unknown): number | null {
  const values = Array.isArray(yieldValue) ? yieldValue : [yieldValue];
  for (const v of values) {
    if (typeof v === 'number' && v > 0) return v;
    if (typeof v === 'string') {
      const m = v.match(/(\d+)/);
      if (m && Number(m[1]) > 0 && Number(m[1]) < 200) return Number(m[1]);
    }
  }
  return null;
}

function textOf(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() || null;
  if (Array.isArray(v)) return textOf(v[0]);
  return null;
}

/** Extract a recipe from page HTML. Returns null when the page has no structured recipe. */
export function extractRecipeFromHtml(html: string, sourceUrl: string | null = null): ParsedRecipe | null {
  const root = parseHtml(html, { blockTextElements: { script: true, style: false } });

  for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
    let data: Json;
    try {
      // Some sites ship invalid control chars in JSON-LD.
      data = JSON.parse(script.rawText.replace(/[\u0000-\u001f]+/g, ' '));
    } catch {
      continue;
    }
    const node = findRecipeNode(data);
    if (!node) continue;
    const lines = (Array.isArray(node.recipeIngredient) ? node.recipeIngredient : node.ingredients) as unknown;
    if (!Array.isArray(lines) || lines.length === 0) continue;
    return {
      title: textOf(node.name),
      servings: parseServings(node.recipeYield),
      sourceUrl,
      source: 'json-ld',
      ingredients: lines
        .filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
        .map((l) => parseIngredientLine(l)),
    };
  }

  // Microdata fallback
  const micro = root.querySelectorAll('[itemprop="recipeIngredient"], [itemprop="ingredients"]');
  if (micro.length > 0) {
    const title = root.querySelector('[itemprop="name"]')?.text.trim() ?? null;
    const yieldEl = root.querySelector('[itemprop="recipeYield"]');
    return {
      title,
      servings: parseServings(yieldEl?.getAttribute('content') ?? yieldEl?.text),
      sourceUrl,
      source: 'microdata',
      ingredients: micro.map((el) => parseIngredientLine(el.text)),
    };
  }
  return null;
}

/**
 * Fetch a URL and extract its recipe. SSRF-guarded: http(s) only, every redirect hop
 * re-checked (pass `guard` to add DNS-level checks), size and time capped. Returns
 * recipe null when the page has no structured data so the caller can fall back to LLM.
 */
export async function fetchRecipe(
  url: string,
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    guard?: (u: URL) => Promise<unknown>;
    /** Servers should pass a fetch that refuses private addresses at connect time. */
    fetch?: typeof fetch;
  } = {},
): Promise<{ recipe: ParsedRecipe | null; html: string }> {
  const check = async (u: URL) => {
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Only http(s) URLs are allowed');
    if (isPrivateHost(u.hostname)) throw new Error('Host not allowed');
    if (opts.guard) await opts.guard(u);
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 10_000);
  try {
    let current = new URL(url);
    let res: Response | null = null;
    for (let hop = 0; hop < 5; hop++) {
      await check(current);
      res = await (opts.fetch ?? fetch)(current, {
        signal: ctrl.signal,
        redirect: 'manual',
        headers: { 'user-agent': 'HaulBot/0.1 (+recipe import)', accept: 'text/html' },
      });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        current = new URL(loc, current);
        continue;
      }
      break;
    }
    if (!res || !res.ok) throw new Error(`Fetch failed: ${res?.status ?? 'too many redirects'}`);
    const max = opts.maxBytes ?? 5_000_000;
    const reader = res.body?.getReader();
    if (!reader) throw new Error('Empty body');
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    const html = new TextDecoder().decode(Buffer.concat(chunks));
    return { recipe: extractRecipeFromHtml(html, current.toString()), html };
  } finally {
    clearTimeout(timer);
  }
}

/** Structured data when it lists ingredients, else an "Ingredients" heading in the page text. */
export function recipeFromPage(html: string, sourceUrl: string | null, structured: ParsedRecipe | null = extractRecipeFromHtml(html, sourceUrl)): ParsedRecipe | null {
  return (structured?.ingredients.length ? structured : null) ?? extractFromPageText(html, sourceUrl);
}

const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8], // "this network"; 0.0.0.0 reaches the local host on Linux
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT, Railway's private network
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];
const BLOCKED_V6: [string, number][] = [
  ['::', 96], // unspecified, loopback and IPv4-compatible
  ['::ffff:0:0', 96], // IPv4-mapped: [::ffff:7f00:1] is 127.0.0.1
  ['64:ff9b::', 96], // NAT64 well-known prefix
  ['64:ff9b:1::', 48], // NAT64 local-use
  ['100::', 64], // discard
  ['2001::', 32], // Teredo, embeds an IPv4 address
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4, embeds an IPv4 address
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // old site-local
  ['ff00::', 8], // multicast
];
// Two lists: Node's BlockList also matches IPv4 addresses against an IPv4-mapped IPv6 rule,
// so a single list holding ::ffff:0:0/96 would block every IPv4 address.
const blockedV4 = new BlockList();
for (const [a, p] of BLOCKED_V4) blockedV4.addSubnet(a, p, 'ipv4');
const blockedV6 = new BlockList();
for (const [a, p] of BLOCKED_V6) blockedV6.addSubnet(a, p, 'ipv6');

/** True for an IP address a server-side fetch must never reach. Anything that isn't an IP counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = isIP(ip);
  if (family === 4) return blockedV4.check(ip, 'ipv4');
  if (family === 6) return blockedV6.check(ip, 'ipv6');
  return true;
}

/**
 * Hostname-level block list. IP literals are checked by range, so IPv6 spellings of private
 * IPv4 addresses ([::ffff:127.0.0.1], [::]) are caught. Names still need a DNS-level check
 * (see apps/api/src/lib/ssrf.ts) since a public name can point at a private address.
 */
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(h.replace(/%.*$/, ''))) return isBlockedAddress(h);
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  return false;
}
