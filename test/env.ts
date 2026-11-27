// Set by global-setup.ts: every `npm test` run gets its own fresh database and Redis key prefix,
// so concurrent runs (e.g. an IDE test runner + a terminal) cannot wipe each other's data.
export const TEST_RUN_ID = process.env.TEST_RUN_ID ?? 'local';
export const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgresql://app:app@localhost:15432/jobs_test?connection_limit=30';
export const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://localhost:16379/15';
