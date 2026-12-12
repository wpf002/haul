import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomId, sha256 } from './crypto';
import type { Store } from './store';

export const SESSION_COOKIE = 'haul_sid';
const TTL_MS = 30 * 24 * 3600 * 1000;

/** The signed-in (anonymous) user, or null. Never writes anything. */
export async function currentUser(req: FastifyRequest, store: Store): Promise<string | null> {
  const raw = req.cookies[SESSION_COOKIE];
  const unsigned = raw ? req.unsignCookie(raw) : null;
  if (!unsigned?.valid || !unsigned.value) return null;
  const s = await store.getSession(sha256(unsigned.value));
  return s && s.expiresAt > new Date() ? s.userId : null;
}

/**
 * Anonymous-first sessions: a user row is created the first time someone saves
 * something (pantry, a list, a Kroger link), so those have an owner. Read-only
 * routes use currentUser and create nothing. The cookie holds a random id;
 * the DB stores only its hash.
 */
export async function requireUser(req: FastifyRequest, reply: FastifyReply, store: Store, secure: boolean): Promise<string> {
  const existing = await currentUser(req, store);
  if (existing) return existing;
  const userId = await store.createUser();
  const sid = randomId();
  await store.createSession(sha256(sid), userId, new Date(Date.now() + TTL_MS));
  reply.setCookie(SESSION_COOKIE, sid, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    signed: true,
    maxAge: TTL_MS / 1000,
  });
  return userId;
}
