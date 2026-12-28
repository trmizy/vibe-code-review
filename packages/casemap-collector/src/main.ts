import { resolve } from 'node:path';
import { Collector } from './server.js';

// Settings come from the environment, so no secret is written in a file.
const env = process.env;
const adminToken = env['COLLECTOR_ADMIN_TOKEN'] ?? '';
if (adminToken.length < 16) {
  process.stderr.write('Set COLLECTOR_ADMIN_TOKEN (16 characters or more), e.g. openssl rand -hex 24\n');
  process.exit(2);
}
const ingestToken = env['COLLECTOR_INGEST_TOKEN'] || undefined;
const port = Number(env['PORT'] ?? 8787);
const host = env['HOST'] ?? '127.0.0.1';
const dataDir = resolve(env['DATA_DIR'] ?? 'data');

const trustProxy = env['TRUST_PROXY'] === '1';
const collector = new Collector({ dataDir, adminToken, trustProxy, ...(ingestToken ? { ingestToken } : {}) });
const server = collector.server();
server.listen(port, host, () => {
  process.stdout.write(`casemap collector on http://${host}:${port} (data in ${dataDir}, ${collector.count} reports loaded${ingestToken ? '' : ', no ingest token: anyone with the URL can post'})\n`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.close(() => process.exit(0)));
