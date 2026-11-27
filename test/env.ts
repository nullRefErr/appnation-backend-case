// Database and Redis settings come from .env.test through the app config; global-setup.ts points
// DATABASE_URL at a fresh per-run database and sets this run id (also used as a Redis key prefix),
// so concurrent runs (e.g. an IDE runner + a terminal) cannot touch each other's data.
export const TEST_RUN_ID = process.env.TEST_RUN_ID ?? 'local';
