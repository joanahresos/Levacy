import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../app.js';
import { audit } from '../audit.js';
import { ROLE_PERMISSIONS } from '../auth/rbac.js';
import { createSession, HttpError, SESSION_COOKIE, setSessionCookie } from '../auth/session.js';
import { hashPassword, passwordPolicyError, sha256, verifyPassword } from '../crypto.js';

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export const authRoutes = ({ cfg, db }: AppDeps) => async (app: FastifyInstance) => {
  app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = z.object({ email: z.string().min(3).max(200), password: z.string().min(1).max(200) }).parse(req.body);
    const email = body.email.trim().toLowerCase();
    const u = (await db.query('SELECT * FROM users WHERE lower(email) = $1', [email])).rows[0];
    const fail = async (reason: string) => {
      await audit(db, null, { action: 'LOGIN_FAILED', entityType: 'user', entityId: u?.id, reason: `${email}: ${reason}` }, req.ip);
      throw new HttpError(401, 'Invalid email or password');
    };
    if (!u || !u.active) return fail('unknown or inactive user');
    if (u.locked_until && new Date(u.locked_until) > new Date()) {
      await audit(db, null, { action: 'LOGIN_LOCKED', entityType: 'user', entityId: u.id }, req.ip);
      throw new HttpError(423, `Account locked after repeated failures. Try again after ${LOCK_MINUTES} minutes or contact an administrator.`);
    }
    if (!(await verifyPassword(body.password, u.password_hash))) {
      const attempts = u.failed_attempts + 1;
      await db.query(`UPDATE users SET failed_attempts = $2::int, locked_until = CASE WHEN $2::int >= $3::int THEN now() + ($4::text || ' minutes')::interval ELSE NULL END WHERE id = $1`, [u.id, attempts, MAX_ATTEMPTS, String(LOCK_MINUTES)]);
      return fail('bad password');
    }
    await db.query('UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [u.id]);
    const s = await createSession(db, cfg, u.id, req);
    setSessionCookie(reply, cfg, s.token, s.expires);
    await audit(db, { id: u.id, email: u.email } as never, { action: 'LOGIN', entityType: 'user', entityId: u.id }, req.ip);
    return { user: { id: u.id, email: u.email, name: u.name, role: u.role, mustChangePassword: u.must_change_password }, csrfToken: s.csrf, permissions: [...ROLE_PERMISSIONS[u.role as keyof typeof ROLE_PERMISSIONS]] };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
    if (req.user) await audit(db, req.user, { action: 'LOGOUT' }, req.ip);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => {
    if (!req.user) throw new HttpError(401, 'Not signed in');
    const u = req.user;
    return { user: { id: u.id, email: u.email, name: u.name, role: u.role, attorneyName: u.attorneyName, mustChangePassword: u.mustChangePassword }, csrfToken: u.csrfToken, permissions: [...ROLE_PERMISSIONS[u.role]] };
  });

  app.post('/api/auth/change-password', async (req) => {
    if (!req.user) throw new HttpError(401, 'Not signed in');
    const body = z.object({ current: z.string(), next: z.string() }).parse(req.body);
    const row = (await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id])).rows[0];
    if (!(await verifyPassword(body.current, row.password_hash))) throw new HttpError(400, 'Current password is incorrect');
    const err = passwordPolicyError(body.next);
    if (err) throw new HttpError(400, err);
    await db.query('UPDATE users SET password_hash = $2, must_change_password = FALSE WHERE id = $1', [req.user.id, await hashPassword(body.next)]);
    await db.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [req.user.id, sha256(req.cookies[SESSION_COOKIE] ?? '')]);
    await audit(db, req.user, { action: 'PASSWORD_CHANGED', entityType: 'user', entityId: req.user.id }, req.ip);
    return { ok: true };
  });
};
