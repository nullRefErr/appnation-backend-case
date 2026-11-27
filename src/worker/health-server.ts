import { createServer, Server } from 'node:http';
import { HealthReport } from '../shared/health';
import { Logger } from '../shared/logger';

/**
 * Minimal HTTP server for the worker's Kubernetes probes (the worker has no API):
 *   GET /health/live   200 while the process runs
 *   GET /health/ready  (also /health) readiness report
 */
export function startHealthServer(port: number, readiness: () => Promise<HealthReport>, log: Logger): Server {
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { error: 'method_not_allowed' });
    if (req.url === '/health/live') return send(200, { status: 'ok' });
    if (req.url === '/health/ready' || req.url === '/health') {
      return void readiness().then((r) => send(r.httpStatus, r.body));
    }
    send(404, { error: 'not_found' });
  });
  server.on('error', (err) => {
    log.fatal({ jobId: null, err: err.message, port }, 'health server failed');
    process.exit(1);
  });
  server.listen(port, () => log.info({ jobId: null, port }, 'worker health server listening'));
  return server;
}
