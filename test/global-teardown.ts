import { Client } from 'pg';
import { ADMIN_URL } from './global-setup';

export default async function globalTeardown() {
  const dbName = process.env.TEST_DB_NAME;
  if (!dbName || process.env.KEEP_TEST_DB) return;
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
}
