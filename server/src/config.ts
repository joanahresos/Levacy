/**
 * Configuration from environment variables. In production these are injected by
 * the platform's secrets manager (see docs/OPERATIONS_GUIDE.md). No production
 * credentials are required to build or run the prototype.
 */
import { z } from 'zod';

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().default('postgres://postgres@localhost:5433/levacy'),
  /** 32-byte key, base64. Encrypts integration tokens at rest. REQUIRED in production. */
  ENCRYPTION_KEY: z.string().optional(),
  /** Public base URL of this app (for OAuth redirect URIs and cookie security). */
  APP_BASE_URL: z.string().default('http://localhost:5173'),
  SESSION_TTL_HOURS: z.coerce.number().default(10),
  SESSION_IDLE_MINUTES: z.coerce.number().default(60),

  CLIO_CLIENT_ID: z.string().optional(),
  CLIO_CLIENT_SECRET: z.string().optional(),
  /** US: https://app.clio.com · CA: https://ca.app.clio.com · EU: https://eu.app.clio.com · AU: https://au.app.clio.com */
  CLIO_BASE_URL: z.string().default('https://app.clio.com'),
  CLIO_REDIRECT_PATH: z.string().default('/api/integrations/clio/callback'),
  /** Hard safety switch. Write-back is not implemented; this must remain false. */
  CLIO_WRITEBACK_ENABLED: z.enum(['true', 'false']).default('false'),
  SYNC_SCHEDULE_MINUTES: z.coerce.number().int().min(0).default(0),

  /** Google service account JSON (base64) with read-only Sheets scope, for tracker import. */
  GOOGLE_SERVICE_ACCOUNT_JSON_B64: z.string().optional(),
  TRACKER_SPREADSHEET_ID: z.string().optional(),

  /** Directory with the built web app to serve (production). */
  WEB_DIST_DIR: z.string().optional(),
  LOG_LEVEL: z.string().default('info'),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = Env.parse(env);
  if (cfg.NODE_ENV === 'production') {
    if (!cfg.ENCRYPTION_KEY) throw new Error('ENCRYPTION_KEY is required in production');
    if (!cfg.APP_BASE_URL.startsWith('https://')) throw new Error('APP_BASE_URL must be https in production');
  }
  if (cfg.CLIO_WRITEBACK_ENABLED === 'true') {
    throw new Error('CLIO_WRITEBACK_ENABLED=true is not permitted: Clio write-back requires a separately tested and expressly approved release.');
  }
  return cfg;
}
