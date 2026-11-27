import { config } from '../src/config';

// Connection settings come from .env.test via the app config; global-setup.ts points
// DATABASE_URL at a fresh per-run database and sets the run id (also used as a Redis key
// prefix), so concurrent runs (e.g. an IDE runner + a terminal) cannot touch each other's data.
export const TEST_RUN_ID = process.env.TEST_RUN_ID ?? 'local';
export const TEST_DB = config.databaseUrl;
export const TEST_REDIS = config.redisUrl;
