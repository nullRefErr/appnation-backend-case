import { Client } from 'pg';
import { adminUrl } from './global-setup';

export default async function globalTeardown() {
  const dbName = process.env.TEST_DB_NAME;
  if (!dbName || !process.env.DATABASE_URL) return;
  const admin = new Client({ connectionString: adminUrl(process.env.DATABASE_URL) });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
}
