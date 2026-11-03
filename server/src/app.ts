import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { toJSONSafe } from '@levacy/core';
import { ZodError } from 'zod';
import { HttpError, loadSession, SESSION_COOKIE } from './auth/session.js';
import type { Config } from './config.js';
import { SecretBox } from './crypto.js';
import type { Db } from './db/pool.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { dataRoutes } from './routes/data.js';
import { workflowRoutes } from './routes/workflow.js';

export interface AppDeps {
  cfg: Config;
  db: Db;
  box: SecretBox;
  fetchImpl?: typeof fetch;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { cfg, db } = deps;
  const app = Fastify({
    logger: cfg.NODE_ENV === 'test' ? false : {
      level: cfg.LOG_LEVEL,
      // Never log request bodies, cookies or auth headers (client financial data / credentials).
      redact: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-csrf-token"]'],
      serializers: { req: (r) => ({ method: r.method, url: r.url.split('?')[0], ip: r.ip }) },
    },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: cfg.NODE_ENV === 'production',
  });

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], frameAncestors: ["'none'"] } },
  });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
  await app.register(rateLimit, { global: false });

  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    req.user = await loadSession(db, cfg, req.cookies[SESSION_COOKIE]);
    // CSRF: state-changing requests must echo the per-session token in a header (SameSite=strict cookie as well).
    if (req.user && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.url.startsWith('/api/auth/login')) {
      if (req.headers['x-csrf-token'] !== req.user.csrfToken) throw new HttpError(403, 'CSRF token missing or invalid');
    }
    // Do not cache API responses containing client financial information.
  });
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    return payload;
  });
  app.addHook('preSerialization', async (_req, _reply, payload) => toJSONSafe(payload));

  app.setErrorHandler((err: Error & { statusCode?: number; details?: unknown; validation?: unknown }, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'Invalid request', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    const status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode < 500 ? err.statusCode : (err as { details?: unknown }).details ? 400 : 500;
    if (status >= 500 && process.env.LBI_DEBUG) console.error(err);
    if (status >= 500) req.log.error({ err: { message: err.message, stack: err.stack } }, 'request failed');
    reply.status(status).send({ error: status >= 500 ? 'Internal error' : err.message, details: (err as HttpError).details });
  });

  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { ok: true };
  });

  await app.register(authRoutes(deps));
  await app.register(dataRoutes(deps));
  await app.register(workflowRoutes(deps));
  await app.register(adminRoutes(deps));

  if (cfg.WEB_DIST_DIR) registerStatic(app, cfg.WEB_DIST_DIR);
  return app;
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };

/** Minimal static file server for the built SPA with strict path containment. */
function registerStatic(app: FastifyInstance, dir: string) {
  const root = resolve(dir);
  app.get('/*', async (req, reply) => {
    const raw = decodeURIComponent((req.params as { '*': string })['*'] ?? '');
    if (raw.includes('\0') || raw.startsWith('api/')) return reply.status(404).send({ error: 'Not found' });
    const candidate = resolve(root, normalize(raw));
    let file = candidate.startsWith(root + sep) || candidate === root ? candidate : join(root, 'index.html');
    try {
      if (!(await stat(file)).isFile()) file = join(root, 'index.html');
    } catch {
      file = join(root, 'index.html');
    }
    reply.header('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
    if (file.includes(`${sep}assets${sep}`)) reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    return reply.send(await readFile(file));
  });
}
