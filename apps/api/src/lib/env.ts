import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';

/** Hosts that can't hold multi-line values store the PEM with literal "\\n". */
const pemFromEnv = (v: string) => v.replace(/\\n/g, '\n').trim();

function isPrivateKeyPem(pem: string): boolean {
  try {
    createPrivateKey(pem);
    return true;
  } catch {
    return false;
  }
}

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Railway injects PORT.
  API_PORT: z.coerce.number().default(Number(process.env.PORT ?? 4000)),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
  API_PUBLIC_URL: z.string().url().default('http://localhost:4000'),
  TOKEN_ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64'),
  SESSION_SECRET: z.string().min(32),
  DATABASE_URL: z.string().optional(),
  KROGER_CLIENT_ID: z.string().default(''),
  KROGER_CLIENT_SECRET: z.string().default(''),
  KROGER_REDIRECT_URI: z.string().url().default('http://localhost:4000/auth/kroger/callback'),
  KROGER_API_BASE: z.string().url().default('https://api.kroger.com/v1'),
  INSTACART_API_KEY: z.string().default(''),
  INSTACART_API_BASE: z.string().url().default('https://connect.dev.instacart.tools'),
  INSTACART_LINKBACK_URL: z.string().url().optional(),
  // guid, not uuid: zod 4's uuid() also checks RFC version bits, which a Walmart consumer ID needn't have.
  WALMART_CONSUMER_ID: z.union([z.literal(''), z.guid()]).default(''),
  WALMART_KEY_VERSION: z.union([z.literal(''), z.coerce.number().int().positive()]).default(''),
  WALMART_PRIVATE_KEY: z
    .string()
    .default('')
    .transform(pemFromEnv)
    .refine((v) => v === '' || isPrivateKeyPem(v), 'must be a PEM private key'),
  ANTHROPIC_API_KEY: z.string().default(''),
  RERANK_MODEL: z.string().default('claude-haiku-5-5'),
  EXTRACT_MODEL: z.string().default('claude-haiku-5-5'),
  /**
   * Which proxy hops to trust for the client IP (rate-limit key), as proxy-addr names and CIDRs.
   * The default trusts only private and Railway-internal hops, so the client can't pick its own IP
   * by sending X-Forwarded-For. Used when NODE_ENV=production.
   */
  TRUST_PROXY: z
    .string()
    .default('loopback,uniquelocal,100.64.0.0/10')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  /** Retailer catalog searches per day, shared by all users. Keeps anonymous traffic inside the API quotas. */
  KROGER_DAILY_SEARCHES: z.coerce.number().int().positive().default(8000),
  /** Each Walmart search is two API calls (/search, then /items for store prices). */
  WALMART_DAILY_SEARCHES: z.coerce.number().int().positive().default(2000),
  /** Store-finder lookups per day per retailer, shared by all users. */
  STORE_LOOKUPS_DAILY: z.coerce.number().int().positive().default(1500),
  /** Basket builds and comparisons per client IP per day. */
  CLIENT_DAILY_BASKETS: z.coerce.number().int().positive().default(100),
  /** LLM reranks per day, shared by all users. Past this, lines keep their rule-based order. */
  LLM_DAILY_RERANKS: z.coerce.number().int().positive().default(3000),
  /** LLM reads of pages with no recipe card, per day, shared by all users. */
  LLM_DAILY_PAGE_READS: z.coerce.number().int().positive().default(300),
  /** LLM page reads per client IP per day. */
  CLIENT_DAILY_PAGE_READS: z.coerce.number().int().positive().default(20),
  /** Offline catalog and a no-op cart, for running the app without retailer keys. */
  DEMO_MODE: z
    .enum(['true', 'false', '1', '0', ''])
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
})
  .refine((e) => !(e.DEMO_MODE && e.NODE_ENV === 'production'), { message: 'DEMO_MODE cannot run in production', path: ['DEMO_MODE'] })
  .refine((e) => new Set([e.WALMART_CONSUMER_ID === '', e.WALMART_KEY_VERSION === '', e.WALMART_PRIVATE_KEY === '']).size === 1, {
    message: 'set all three WALMART_ vars or none',
    path: ['WALMART_CONSUMER_ID'],
  });
export type Env = z.infer<typeof Env>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    // Name the bad keys, never echo values.
    const keys = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid environment: ${keys}`);
  }
  return parsed.data;
}
