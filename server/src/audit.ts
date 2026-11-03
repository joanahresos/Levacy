import type { Queryable } from './db/pool.js';
import type { SessionUser } from './auth/session.js';

export interface AuditEvent {
  action: string;
  entityType?: string;
  entityId?: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
}

/** Append to the immutable audit log. Never include credentials or tokens in `before`/`after`. */
export async function audit(db: Queryable, user: SessionUser | null, ev: AuditEvent, ip?: string): Promise<void> {
  await db.query(
    `INSERT INTO audit_log(user_id, user_email, action, entity_type, entity_id, before, after, reason, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [user?.id ?? null, user?.email ?? null, ev.action, ev.entityType ?? null, ev.entityId ?? null,
      ev.before === undefined ? null : JSON.stringify(ev.before), ev.after === undefined ? null : JSON.stringify(ev.after), ev.reason ?? null, ip ?? null],
  );
}
