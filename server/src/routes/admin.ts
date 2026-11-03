/**
 * Administration: users, Clio connection, synchronisation, imports, tracker, settings, audit.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { FIELD_MAPPING, TAB_DEFINITIONS, toCents } from '@levacy/core';
import type { AppDeps } from '../app.js';
import { audit } from '../audit.js';
import { ROLES } from '../auth/rbac.js';
import { HttpError, requirePermission } from '../auth/session.js';
import { clientFor, oauthFor, runClioSync, saveTokens } from '../clio/sync.js';
import { CLIO_RESOURCES } from '../clio/mapper.js';
import { hashPassword, passwordPolicyError, randomToken, sha256 } from '../crypto.js';
import { withTx } from '../db/pool.js';
import { CSV_TYPES, importCsv, previewCsv, type CsvType } from '../imports/csv.js';
import { readGoogleSheet, readXlsx, storeTrackerImport } from '../imports/tracker.js';
import { runReconciliation } from '../services/reconciliation.js';

const STATE_COOKIE = 'lbi_clio_state';

export const adminRoutes = ({ cfg, db, box, fetchImpl }: AppDeps) => async (app: FastifyInstance) => {
  // ------------------------------------------------------------------- Users
  app.get('/api/users', async (req) => {
    requirePermission(req, 'users:manage');
    return { users: (await db.query(`SELECT id, email, name, role, attorney_name, active, last_login_at, created_at, locked_until FROM users ORDER BY name`)).rows, roles: ROLES };
  });

  app.post('/api/users', async (req) => {
    const user = requirePermission(req, 'users:manage');
    const b = z.object({ email: z.string().email(), name: z.string().min(1).max(200), role: z.enum(ROLES), attorneyName: z.string().max(200).optional(), temporaryPassword: z.string() }).parse(req.body);
    const err = passwordPolicyError(b.temporaryPassword);
    if (err) throw new HttpError(400, err);
    const r = await db.query(`INSERT INTO users(email, name, role, attorney_name, password_hash, must_change_password) VALUES ($1,$2,$3,$4,$5,TRUE) RETURNING id`, [b.email.toLowerCase(), b.name, b.role, b.attorneyName ?? null, await hashPassword(b.temporaryPassword)]);
    await audit(db, user, { action: 'USER_CREATED', entityType: 'user', entityId: r.rows[0].id, after: { email: b.email, role: b.role } }, req.ip);
    return { id: r.rows[0].id };
  });

  app.patch('/api/users/:id', async (req) => {
    const user = requirePermission(req, 'users:manage');
    const id = z.string().uuid().parse((req.params as { id: string }).id);
    const b = z.object({ role: z.enum(ROLES).optional(), active: z.boolean().optional(), attorneyName: z.string().max(200).nullable().optional(), unlock: z.boolean().optional() }).parse(req.body);
    if (id === user.id && (b.active === false || (b.role && b.role !== 'ADMINISTRATOR'))) throw new HttpError(409, 'You cannot deactivate or demote yourself.');
    const before = (await db.query(`SELECT role, active, attorney_name FROM users WHERE id = $1`, [id])).rows[0];
    if (!before) throw new HttpError(404, 'User not found');
    await db.query(`UPDATE users SET role = COALESCE($2, role), active = COALESCE($3, active), attorney_name = CASE WHEN $4::boolean THEN $5 ELSE attorney_name END, locked_until = CASE WHEN $6 THEN NULL ELSE locked_until END, failed_attempts = CASE WHEN $6 THEN 0 ELSE failed_attempts END WHERE id = $1`, [id, b.role ?? null, b.active ?? null, b.attorneyName !== undefined, b.attorneyName ?? null, b.unlock === true]);
    if (b.active === false || b.role) await db.query(`DELETE FROM sessions WHERE user_id = $1`, [id]);
    await audit(db, user, { action: 'USER_UPDATED', entityType: 'user', entityId: id, before, after: b }, req.ip);
    return { ok: true };
  });

  // ------------------------------------------------------------ Clio integration
  app.get('/api/integrations/clio', async (req) => {
    requirePermission(req, 'sync:run');
    const cred = (await db.query(`SELECT account_label, updated_at FROM integration_credentials WHERE provider = 'CLIO'`)).rows[0];
    const runs = (await db.query(`SELECT id, source, kind, status, started_at, finished_at, stats, error FROM sync_runs ORDER BY started_at DESC LIMIT 25`)).rows;
    const cursors = (await db.query(`SELECT * FROM sync_cursors WHERE source = 'CLIO' ORDER BY resource`)).rows;
    return {
      configured: oauthFor(cfg).configured, connected: !!cred, account: cred?.account_label ?? null, connectedAt: cred?.updated_at ?? null,
      baseUrl: cfg.CLIO_BASE_URL, scheduleMinutes: cfg.SYNC_SCHEDULE_MINUTES, writeBackEnabled: false, resources: Object.keys(CLIO_RESOURCES), runs, cursors,
    };
  });

  app.get('/api/integrations/clio/connect', async (req, reply) => {
    requirePermission(req, 'integrations:manage');
    const state = randomToken(24);
    reply.setCookie(STATE_COOKIE, sha256(state), { httpOnly: true, sameSite: 'lax', secure: cfg.APP_BASE_URL.startsWith('https://'), path: '/api/integrations/clio', maxAge: 600 });
    return reply.redirect(oauthFor(cfg).authorizeUrl(state));
  });

  app.get('/api/integrations/clio/callback', async (req, reply) => {
    const user = requirePermission(req, 'integrations:manage');
    const q = z.object({ code: z.string().optional(), state: z.string(), error: z.string().optional() }).parse(req.query);
    const expected = req.cookies[STATE_COOKIE];
    reply.clearCookie(STATE_COOKIE, { path: '/api/integrations/clio' });
    if (!expected || expected !== sha256(q.state)) throw new HttpError(400, 'OAuth state mismatch');
    if (q.error || !q.code) throw new HttpError(400, `Clio authorisation was not granted (${q.error ?? 'no code'})`);
    const tokens = await oauthFor(cfg).exchangeCode(q.code);
    await saveTokens(db, box, tokens, user.id);
    let label: string | undefined;
    try {
      const me = await clientFor(cfg, db, box, fetchImpl).whoAmI();
      label = me?.name;
      await db.query(`UPDATE integration_credentials SET account_label = $1 WHERE provider = 'CLIO'`, [label]);
    } catch { /* label is optional */ }
    await audit(db, user, { action: 'CLIO_CONNECTED', entityType: 'integration', entityId: 'CLIO', after: { account: label } }, req.ip);
    return reply.redirect(`${cfg.APP_BASE_URL}/settings?clio=connected`);
  });

  app.post('/api/integrations/clio/disconnect', async (req) => {
    const user = requirePermission(req, 'integrations:manage');
    await db.query(`DELETE FROM integration_credentials WHERE provider = 'CLIO'`);
    await audit(db, user, { action: 'CLIO_DISCONNECTED', entityType: 'integration', entityId: 'CLIO' }, req.ip);
    return { ok: true };
  });

  app.post('/api/sync/clio', async (req) => {
    const user = requirePermission(req, 'sync:run');
    const b = z.object({ kind: z.enum(['HISTORICAL', 'INCREMENTAL', 'MANUAL']).default('INCREMENTAL'), createdSince: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body ?? {});
    await audit(db, user, { action: 'CLIO_SYNC_STARTED', after: b }, req.ip);
    const result = await runClioSync(db, cfg, clientFor(cfg, db, box, fetchImpl), b.kind, user.id, { createdSince: b.createdSince });
    if (result.status !== 'FAILED') await runReconciliation(db, user);
    return result;
  });

  // --------------------------------------------------------------- CSV imports
  app.get('/api/imports/csv/templates', async (req) => {
    requirePermission(req, 'tracker:import');
    return { types: CSV_TYPES };
  });

  const readUpload = async (req: Parameters<typeof requirePermission>[0]) => {
    const file = await (req as any).file();
    if (!file) throw new HttpError(400, 'No file uploaded');
    return { name: String(file.filename).slice(0, 200), buf: await file.toBuffer() as Buffer };
  };

  app.post('/api/imports/csv/:type/preview', async (req) => {
    requirePermission(req, 'tracker:import');
    const type = z.enum(Object.keys(CSV_TYPES) as [CsvType, ...CsvType[]]).parse((req.params as { type: string }).type);
    const f = await readUpload(req);
    return previewCsv(type, f.buf.toString('utf8'));
  });

  app.post('/api/imports/csv/:type/commit', async (req) => {
    const user = requirePermission(req, 'tracker:import');
    const type = z.enum(Object.keys(CSV_TYPES) as [CsvType, ...CsvType[]]).parse((req.params as { type: string }).type);
    const f = await readUpload(req);
    const result = await withTx(db, (tx) => importCsv(tx, type, f.buf.toString('utf8'), user.id, f.name));
    await audit(db, user, { action: 'CSV_IMPORTED', entityType: 'sync_run', entityId: result.runId, after: { type, file: f.name, sha256: sha256(f.buf), rows: result.rows } }, req.ip);
    await runReconciliation(db, user);
    return result;
  });

  // ------------------------------------------------------------- Tracker import
  app.post('/api/imports/tracker/xlsx', async (req) => {
    const user = requirePermission(req, 'tracker:import');
    const f = await readUpload(req);
    if (!/\.xlsx$/i.test(f.name)) throw new HttpError(400, 'Upload the tracker as .xlsx (File → Download → Microsoft Excel)');
    const tabs = await readXlsx(f.buf);
    const result = await withTx(db, (tx) => storeTrackerImport(tx, tabs, { sourceName: f.name, fileSha256: sha256(f.buf), userId: user.id }));
    await audit(db, user, { action: 'TRACKER_IMPORTED', entityType: 'tracker_import', entityId: result.importId, after: { file: f.name, rows: result.rows, issues: result.issues } }, req.ip);
    await runReconciliation(db, user);
    return result;
  });

  app.post('/api/imports/tracker/google', async (req) => {
    const user = requirePermission(req, 'tracker:import');
    const b = z.object({ spreadsheetId: z.string().regex(/^[A-Za-z0-9_-]{20,}$/).optional() }).parse(req.body ?? {});
    const id = b.spreadsheetId ?? cfg.TRACKER_SPREADSHEET_ID;
    if (!cfg.GOOGLE_SERVICE_ACCOUNT_JSON_B64) throw new HttpError(409, 'Google service account is not configured (GOOGLE_SERVICE_ACCOUNT_JSON_B64). Upload an .xlsx export instead.');
    if (!id) throw new HttpError(400, 'Spreadsheet ID required');
    const sheet = await readGoogleSheet(cfg.GOOGLE_SERVICE_ACCOUNT_JSON_B64, id, fetchImpl);
    const result = await withTx(db, (tx) => storeTrackerImport(tx, sheet.tabs, { sourceName: sheet.title, spreadsheetId: id, userId: user.id }));
    await audit(db, user, { action: 'TRACKER_IMPORTED', entityType: 'tracker_import', entityId: result.importId, after: { spreadsheetId: id, rows: result.rows, issues: result.issues } }, req.ip);
    await runReconciliation(db, user);
    return result;
  });

  app.get('/api/tracker', async (req) => {
    requirePermission(req, 'reconciliation:view');
    const imp = (await db.query(`SELECT i.*, u.email AS imported_by_email FROM tracker_imports i LEFT JOIN users u ON u.id = i.imported_by ORDER BY imported_at DESC LIMIT 10`)).rows;
    const active = imp.find((i) => i.active);
    const issues = active ? (await db.query(`SELECT code, tab, ref, matter_number, message FROM tracker_issues WHERE import_id = $1 ORDER BY tab, id`, [active.id])).rows : [];
    return { imports: imp, issues, mapping: { tabs: TAB_DEFINITIONS.map((t) => ({ pattern: t.match.source, ...t.def })), fields: FIELD_MAPPING } };
  });

  // ------------------------------------------------------------------ Settings
  const SettingsBody = z.object({
    'ledger.trustApplicationPolicy': z.enum(['CLIO_RECORD_IS_AUTHORIZATION', 'REQUIRE_APP_APPROVAL']).optional(),
    'profitability.costRates': z.record(z.string(), z.string().regex(/^\d+(\.\d{1,2})?$/)).optional(),
  });

  app.get('/api/settings', async (req) => {
    requirePermission(req, 'dashboard:view');
    const rows = (await db.query(`SELECT key, value, updated_at FROM settings`)).rows;
    return { settings: Object.fromEntries(rows.map((r) => [r.key, r.value])), defaults: { 'ledger.trustApplicationPolicy': 'CLIO_RECORD_IS_AUTHORIZATION' }, clioWriteBack: 'DISABLED — not implemented; requires a separately tested and expressly approved release.' };
  });

  app.put('/api/settings', async (req) => {
    const user = requirePermission(req, 'settings:manage');
    const b = SettingsBody.parse(req.body);
    for (const [k, v] of Object.entries(b)) {
      if (v === undefined) continue;
      if (k === 'profitability.costRates') for (const x of Object.values(v as Record<string, string>)) toCents(x);
      const before = (await db.query(`SELECT value FROM settings WHERE key = $1`, [k])).rows[0]?.value ?? null;
      await db.query(`INSERT INTO settings(key, value, updated_by) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [k, JSON.stringify(v), user.id]);
      await audit(db, user, { action: 'SETTING_CHANGED', entityType: 'setting', entityId: k, before, after: v }, req.ip);
    }
    return { ok: true };
  });

  // --------------------------------------------------------------------- Audit
  app.get('/api/audit', async (req) => {
    requirePermission(req, 'audit:view');
    const q = z.object({ entityType: z.string().optional(), entityId: z.string().optional(), action: z.string().optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    for (const [col, v] of [['entity_type', q.entityType], ['entity_id', q.entityId], ['action', q.action]] as const) if (v) { params.push(v); where.push(`${col} = $${params.length}`); }
    params.push(q.limit);
    return { events: (await db.query(`SELECT id, at, user_email, action, entity_type, entity_id, before, after, reason FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, id DESC LIMIT $${params.length}`, params)).rows };
  });
};
