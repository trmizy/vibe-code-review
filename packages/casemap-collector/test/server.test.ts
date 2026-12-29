import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Collector, validate } from '../src/server.js';

const ADMIN = 'admin-token-0123456789';
const INGEST = 'ingest-token-xyz';
const servers: { close(): void }[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function start(opts: Partial<ConstructorParameters<typeof Collector>[0]> = {}): Promise<{ url: string; dir: string; collector: Collector }> {
  const dir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'collector-'));
  const collector = new Collector({ dataDir: dir, adminToken: ADMIN, ingestToken: INGEST, ...opts });
  const server = collector.server();
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, dir, collector };
}

const crash = (fp = 'abcdef0123456789', version = '0.0.1') => ({
  schema: 1, kind: 'crash', casemap: version, command: 'run', node: '24.0.0', platform: 'win32', arch: 'x64', fingerprint: fp,
  error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x\n    at f (<cwd>/a.js:1:2)' },
});

function post(url: string, body: unknown, token = INGEST): Promise<Response> {
  return fetch(`${url}/v1/reports`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}
function get(url: string, path: string, token = ADMIN): Promise<Response> {
  return fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

describe('collector', () => {
  it('stores a report, lists it and groups the same bug', async () => {
    const { url, dir } = await start();
    const r1 = await post(url, crash());
    expect(r1.status).toBe(201);
    const { id } = (await r1.json()) as { id: string };
    expect(id).toMatch(/^r_[0-9a-f]{12}$/);
    await post(url, crash('abcdef0123456789', '0.0.2'));
    await post(url, crash('1111111111111111'));
    await post(url, { schema: 1, kind: 'feedback', fingerprint: '2222222222222222', message: 'diff should accept labels' });

    const list = (await (await get(url, '/v1/reports?kind=crash&limit=10')).json()) as { reports: { id: string }[] };
    expect(list.reports).toHaveLength(3);
    expect(list.reports[2]?.id).toBe(id);
    const groups = (await (await get(url, '/v1/groups')).json()) as { groups: { fingerprint: string; count: number; versions: string[] }[] };
    expect(groups.groups[0]).toMatchObject({ fingerprint: 'abcdef0123456789', count: 2, versions: ['0.0.1', '0.0.2'] });
    expect(groups.groups).toHaveLength(3);

    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0] as string), 'utf8').trim().split('\n')).toHaveLength(4);
  });

  it('keeps only known fields and stores no IP address', async () => {
    const { url, dir } = await start();
    await post(url, { ...crash(), cases: ['secret case text'], ip: '1.2.3.4', extra: { a: 1 } });
    const line = readFileSync(join(dir, readdirSync(dir)[0] as string), 'utf8');
    expect(line).not.toContain('secret case text');
    expect(line).not.toContain('1.2.3.4');
    expect(line).not.toContain('127.0.0.1');
    const stored = JSON.parse(line) as { source?: string };
    expect(Object.keys(stored).sort()).toEqual(['arch', 'casemap', 'command', 'error', 'fingerprint', 'id', 'kind', 'node', 'platform', 'receivedAt', 'source']);
    // The source is a keyed hash of the network, not the address.
    expect(stored.source).toMatch(/^[0-9a-f]{16}$/);
    expect(stored.source).not.toContain('127');
  });

  it('reloads stored reports after a restart', async () => {
    const first = await start();
    await post(first.url, crash());
    const second = await start({ dataDir: first.dir });
    expect(second.collector.count).toBe(1);
  });

  it('checks tokens', async () => {
    const { url } = await start();
    expect((await post(url, crash(), 'wrong')).status).toBe(401);
    expect((await get(url, '/v1/reports', INGEST)).status).toBe(401);
    expect((await fetch(`${url}/v1/groups`)).status).toBe(401);
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
    expect(() => new Collector({ dataDir: mkdtempSync(join(tmpdir(), 'c-')), adminToken: 'short' })).toThrow('at least 16');
  });

  it('rejects bad, oversized and too frequent reports', async () => {
    const { url } = await start({ maxBodyBytes: 2000, ratePerMinute: 3 });
    expect((await post(url, 'not json')).status).toBe(400);
    expect((await post(url, { ...crash(), fingerprint: 'not-hex!' })).status).toBe(400);
    expect((await post(url, { ...crash(), error: { name: 'E', message: 'x'.repeat(5000), stack: '' } })).status).toBe(413);
    expect((await post(url, crash())).status).toBe(429);
  });

  it('caps reports per day', async () => {
    const { url } = await start({ maxPerDay: 1 });
    expect((await post(url, crash())).status).toBe(201);
    expect((await post(url, crash())).status).toBe(429);
  });

  it('behind a proxy, takes the address the proxy added, not one the sender wrote', async () => {
    const { url } = await start({ trustProxy: true });
    const send = (xff: string) =>
      fetch(`${url}/v1/reports`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${INGEST}`, 'x-forwarded-for': xff }, body: JSON.stringify(crash()) });
    // The same real client (203.0.113.7) pretends to come from two other networks.
    expect((await send('198.51.100.1, 203.0.113.7')).status).toBe(201);
    expect((await send('192.0.2.1, 203.0.113.7')).status).toBe(201);
    expect((await send('203.0.113.99')).status).toBe(201);
    const groups = (await (await get(url, '/v1/groups')).json()) as { groups: { count: number; sources: number }[] };
    expect(groups.groups[0]).toMatchObject({ count: 3, sources: 1 });
  });
});

describe('validate', () => {
  it('needs an error for crashes and a message for feedback, and caps lengths', () => {
    expect(validate({ ...crash(), error: undefined })).toBe('a crash report needs "error"');
    expect(validate({ schema: 1, kind: 'feedback', fingerprint: 'abcdef01' })).toBe('feedback needs "message"');
    expect(validate({ schema: 2 })).toBe('unsupported schema');
    expect(validate({ ...crash(), product: 'other' })).toBe('unknown product');
    const long = validate({ ...crash(), command: 'c'.repeat(500) });
    expect(typeof long !== 'string' && long.command.length).toBe(64);
  });

  it('records a status per group, needs the admin token, and keeps it across restarts', async () => {
    const { url, dir } = await start();
    await post(url, crash());
    const setStatus = (body: unknown, token = ADMIN): Promise<Response> =>
      fetch(`${url}/v1/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    expect((await setStatus({ fingerprint: 'abcdef0123456789', status: 'pr-open', version: '0.0.1' }, INGEST)).status).toBe(401);
    expect((await setStatus({ fingerprint: 'abcdef0123456789', status: 'merged', version: '0.0.1' })).status).toBe(400);
    expect((await setStatus({ fingerprint: 'abcdef0123456789', status: 'pr-open', version: 'x' })).status).toBe(400);
    expect((await setStatus({ fingerprint: 'abcdef0123456789', status: 'pr-open', version: '0.0.1', url: 'javascript:alert(1)' })).status).toBe(400);
    const ok = await setStatus({ fingerprint: 'abcdef0123456789', status: 'pr-open', version: '0.0.1', url: 'https://github.com/o/r/pull/1', note: 'n'.repeat(5000) });
    expect(ok.status).toBe(200);
    const groups = async (u: string) => ((await (await get(u, '/v1/groups')).json()) as { groups: { status?: { status: string; url?: string; note?: string } }[] }).groups;
    const g = (await groups(url))[0];
    expect(g?.status).toMatchObject({ status: 'pr-open', url: 'https://github.com/o/r/pull/1' });
    expect(g?.status?.note).toHaveLength(1000);
    const again = await start({ dataDir: dir });
    expect((await groups(again.url))[0]?.status?.status).toBe('pr-open');
  });
});

describe('reports from CodeMap (the VS Code extension)', () => {
  it('are kept apart from casemap reports by their version field', () => {
    const r = validate({ ...crash(), product: 'codemap', casemap: 'codemap@0.1.6', node: 'vscode@1.96.2' });
    expect(r).toMatchObject({ product: 'codemap', casemap: 'codemap@0.1.6', node: 'vscode@1.96.2' });
    const bare = validate({ ...crash(), product: 'codemap', casemap: '0.1.6' });
    expect(typeof bare !== 'string' && bare.casemap).toBe('codemap@0.1.6');
    const plain = validate(crash());
    expect(typeof plain !== 'string' && plain.product).toBeUndefined();
  });
});
