import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/** Admin connection used to create / drop the per-run test database. */
export const ADMIN_URL = process.env.TEST_PG_ADMIN_URL ?? 'postgresql://app:app@localhost:15432/postgres';

// Real Postgres + Redis from docker compose. Each run gets a fresh database (dropped in
// global-teardown.ts) with the same migrations as production.
export default async function globalSetup() {
  const runId = `t${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  const dbName = `jobs_test_${runId}`;
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`); // name is generated: [a-z0-9_] only
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  url.searchParams.set('connection_limit', '30');
  process.env.TEST_RUN_ID = runId;
  process.env.TEST_DB_NAME = dbName;
  process.env.TEST_DATABASE_URL = url.toString();

  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'ignore' });
  // Process-level tests spawn the compiled worker, so build the current sources first.
  execSync('npx tsc -p tsconfig.build.json', { stdio: 'inherit' });
}
