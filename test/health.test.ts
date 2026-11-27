import { PrismaClient } from '@prisma/client';
import { assertDatabaseReachable } from '../src/shared/health';
import { logger } from '../src/shared/logger';
import { startApi } from './helpers';

describe('health probes', () => {
  let api: Awaited<ReturnType<typeof startApi>>;
  beforeAll(async () => {
    api = await startApi();
  });
  afterAll(() => api.app.close());

  test('liveness and readiness report up with database and Redis reachable (no X-User-Id needed)', async () => {
    const live = await fetch(`${api.url}/health/live`);
    expect([live.status, await live.json()]).toEqual([200, { status: 'ok' }]);

    for (const path of ['/health/ready', '/health']) {
      const ready = await fetch(`${api.url}${path}`);
      expect([ready.status, await ready.json()]).toEqual([
        200,
        { status: 'ok', checks: { database: 'up', redis: 'up' } },
      ]);
    }
  });
});

test('startup gate: an unreachable database fails fast instead of at the first query', async () => {
  const prisma = new PrismaClient({ datasourceUrl: 'postgresql://app:app@127.0.0.1:1/nowhere' });
  const started = Date.now();
  await expect(assertDatabaseReachable(prisma, logger, 2000)).rejects.toThrow('database unreachable');
  expect(Date.now() - started).toBeLessThan(3000);
  await prisma.$disconnect();
});
