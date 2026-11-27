import { Pool, PoolClient } from 'pg';
import QueryStream from 'pg-query-stream';

export interface ExportRow {
  id: string;
  type: string;
  status: string;
  cost: number;
  attempts: number;
  error_code: string | null;
  result: string | null;
  created_at: Date;
  completed_at: Date | null;
}

const EXPORT_SQL = `
  SELECT id, type, status, cost, attempts, error_code, result, created_at, completed_at
  FROM jobs
  WHERE user_id = $1
  ORDER BY created_at DESC, id DESC`;

/**
 * Streams all of a user's jobs through a server-side cursor (pg-query-stream): Postgres runs ONE
 * query and hands rows over `batchSize` at a time, only when the consumer asks for more.
 *  - Memory: at most ~one batch of rows in this process, regardless of the row count.
 *  - Consistency: one statement => one snapshot; rows changing mid-export do not appear/vanish.
 *  - Early stop: when the consumer stops iterating (client disconnected), the stream is destroyed,
 *    which closes the cursor (ends the query) before the connection goes back to the pool.
 */
export class JobExportRepository {
  constructor(private readonly pool: Pool) {}

  async *streamByUser(userId: string, batchSize = 500): AsyncGenerator<ExportRow> {
    const client: PoolClient = await this.pool.connect();
    const stream = client.query(new QueryStream(EXPORT_SQL, [userId], { batchSize, highWaterMark: batchSize }));
    let failed: Error | undefined;
    try {
      // for-await pulls rows on demand; leaving the loop early destroys the stream (=> cursor.close).
      for await (const row of stream) yield row as ExportRow;
    } catch (err) {
      failed = err as Error;
      throw err;
    } finally {
      if (!stream.destroyed) stream.destroy();
      // Wait until the cursor is really closed before reusing the connection.
      if (!stream.closed) await new Promise((resolve) => stream.once('close', resolve));
      // On error, discard the connection instead of returning a possibly broken one to the pool.
      client.release(failed);
    }
  }
}
