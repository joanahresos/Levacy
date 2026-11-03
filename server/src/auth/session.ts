import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import { randomToken, sha256 } from '../crypto.js';
import type { Db } from '../db/pool.js';
import { can, type Permission, type Role } from './rbac.js';

export const SESSION_COOKIE = 'lbi_session';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  attorneyName: string | null;
  csrfToken: string;
  mustChangePassword: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

export async function createSession(db: Db, cfg: Config, userId: string, req: FastifyRequest): Promise<{ token: string; csrf: string; expires: Date }> {
  const token = randomToken();
  const csrf = randomToken(24);
  const expires = new Date(Date.now() + cfg.SESSION_TTL_HOURS * 3600_000);
  await db.query(
    'INSERT INTO sessions(token_hash, user_id, csrf_token, expires_at, ip, user_agent) VALUES ($1,$2,$3,$4,$5,$6)',
    [sha256(token), userId, csrf, expires, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300)],
  );
  return { token, csrf, expires };
}

export async function loadSession(db: Db, cfg: Config, token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const r = await db.query(
    `SELECT u.id, u.email, u.name, u.role, u.attorney_name, u.must_change_password, s.csrf_token, s.last_seen_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`,
    [sha256(token)],
  );
  const row = r.rows[0];
  if (!row) return null;
  if (Date.now() - new Date(row.last_seen_at).getTime() > cfg.SESSION_IDLE_MINUTES * 60_000) {
    await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
    return null;
  }
  await db.query('UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1', [sha256(token)]);
  return { id: row.id, email: row.email, name: row.name, role: row.role, attorneyName: row.attorney_name, csrfToken: row.csrf_token, mustChangePassword: row.must_change_password };
}

export class HttpError extends Error {
  constructor(public statusCode: number, message: string, public details?: unknown) {
    super(message);
  }
}

/** Throws unless the request is authenticated and holds the permission. */
export function requirePermission(req: FastifyRequest, p: Permission): SessionUser {
  if (!req.user) throw new HttpError(401, 'Authentication required');
  if (req.user.mustChangePassword) throw new HttpError(403, 'Password change required');
  if (!can(req.user.role, p)) throw new HttpError(403, `Permission denied (${p})`);
  return req.user;
}

export function setSessionCookie(reply: FastifyReply, cfg: Config, token: string, expires: Date) {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: cfg.APP_BASE_URL.startsWith('https://'),
    path: '/',
    expires,
  });
}
