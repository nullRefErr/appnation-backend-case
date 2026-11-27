import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/** Same server, `postgres` maintenance database: used to create / drop the per-run test database. */
export const adminUrl = (dbUrl: string) => {
  const u = new URL(dbUrl);
  u.pathname = '/postgres';
  u.search = '';
  return u.toString();
};

// Real Postgres + Redis from docker compose, configured by .env.test. Each run gets a fresh
// database (dropped in global-teardown.ts) with the same migrations as production.
export default async function globalSetup() {
  process.env.APP_ENV ??= 'test'; // npm test, npx jest and IDE runners all load .env.test
  const { config } = await import('../src/config');

  const runId = `t${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  const dbName = `jobs_test_${runId}`;
  const admin = new Client({ connectionString: adminUrl(config.databaseUrl) });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`); // name is generated: [a-z0-9_] only
  await admin.end();

  // Point this run at its own database. Set in the real environment, so it wins over .env.test
  // when the test files load the config.
  const url = new URL(config.databaseUrl);
  url.pathname = `/${dbName}`;
  process.env.DATABASE_URL = url.toString();
  process.env.TEST_RUN_ID = runId;
  process.env.TEST_DB_NAME = dbName;

  execSync('npx prisma migrate deploy', { env: process.env, stdio: 'ignore' });
  // Process-level tests spawn the compiled worker, so build the current sources first.
  execSync('npx tsc -p tsconfig.build.json', { stdio: 'inherit' });
}
