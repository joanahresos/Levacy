import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { SecretBox } from './crypto.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { startScheduler } from './jobs/scheduler.js';

const cfg = loadConfig();
const db = createPool(cfg.DATABASE_URL);
const box = new SecretBox(cfg.ENCRYPTION_KEY, cfg.NODE_ENV !== 'production');
await migrate(db);
const app = await buildApp({ cfg, db, box });
startScheduler({ cfg, db, box }, app.log);
await app.listen({ port: cfg.PORT, host: cfg.HOST });
