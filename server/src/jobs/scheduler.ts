/**
 * Scheduled Clio synchronisation. Enabled when SYNC_SCHEDULE_MINUTES > 0 and Clio is connected.
 * A PostgreSQL advisory lock (inside runClioSync) guarantees one sync at a time across instances.
 */
import type { FastifyBaseLogger } from 'fastify';
import type { AppDeps } from '../app.js';
import { clientFor, runClioSync } from '../clio/sync.js';
import { runReconciliation } from '../services/reconciliation.js';

export function startScheduler({ cfg, db, box, fetchImpl }: AppDeps, log: FastifyBaseLogger): () => void {
  if (!cfg.SYNC_SCHEDULE_MINUTES) return () => {};
  const tick = async () => {
    const connected = (await db.query(`SELECT 1 FROM integration_credentials WHERE provider = 'CLIO'`)).rowCount;
    if (!connected) return;
    try {
      const r = await runClioSync(db, cfg, clientFor(cfg, db, box, fetchImpl), 'SCHEDULED', null);
      log.info({ runId: r.runId, status: r.status }, 'scheduled Clio sync finished');
      if (r.status !== 'FAILED') await runReconciliation(db, null);
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'scheduled Clio sync skipped');
    }
  };
  const handle = setInterval(() => void tick(), cfg.SYNC_SCHEDULE_MINUTES * 60_000);
  return () => clearInterval(handle);
}
