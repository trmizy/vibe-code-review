import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { groupReports, sourceOf, type StoredReport } from '../src/core.js';
import { D1Store, SCHEMA, type D1Database } from '../src/store-d1.js';
import worker from '../src/worker.js';

/** D1's API over a real SQLite database, so the SQL runs for real in tests. */
function fakeD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return {
    prepare(sql: string) {
      let args: unknown[] = [];
      const st = {
        bind(...v: unknown[]) {
          args = v;
          return st;
        },
        first: <T>() => Promise.resolve((db.prepare(sql).get(...(args as never[])) as T | undefined) ?? null),
        all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...(args as never[])) as T[] }),
        run: () => Promise.resolve(db.prepare(sql).run(...(args as never[]))),
      };
      return st;
    },
  };
}

const ADMIN = 'admin-token-0123456789';
const report = (id: string, at: string, fp: string, source: string, version = '0.0.1', platform = 'linux'): StoredReport => ({
  id, receivedAt: at, kind: 'crash', casemap: version, command: 'run', node: '22', platform, arch: 'x64', fingerprint: fp, source,
  error: { name: 'TypeError', message: `m ${id}`, stack: 's' },
});

describe('D1 store', () => {
  it('groups like the file store: counts, distinct sources, versions, latest report and status', async () => {
    const store = new D1Store(fakeD1());
    const rs = [
      report('r_1', '2026-12-27T10:00:00.000Z', 'aaaaaaaa', 's1'),
      report('r_2', '2026-12-28T10:00:00.000Z', 'aaaaaaaa', 's2', '0.0.2', 'win32'),
      report('r_3', '2026-12-28T11:00:00.000Z', 'aaaaaaaa', 's1'),
      report('r_4', '2026-12-28T09:00:00.000Z', 'bbbbbbbb', 's3'),
    ];
    for (const r of rs) await store.add(r);
    const st = { status: 'pr-open' as const, version: '0.0.1', at: '2026-12-28T12:00:00.000Z' };
    await store.setStatus('aaaaaaaa', st);
    await store.setStatus('aaaaaaaa', { ...st, status: 'needs-human' });
    const groups = await store.groups('crash');
    expect(groups).toEqual(groupReports(rs, new Map([['aaaaaaaa', { ...st, status: 'needs-human' }]]), 'crash'));
    expect(groups[0]).toMatchObject({ fingerprint: 'aaaaaaaa', count: 3, sources: 2, versions: ['0.0.1', '0.0.2'], firstSeen: '2026-12-27T10:00:00.000Z', status: { status: 'needs-human' } });
    expect(groups[0]?.latest.id).toBe('r_3');
    expect(await store.groups('feedback')).toEqual([]);
    expect((await store.list('crash', 'aaaaaaaa', 2)).map((r) => r.id)).toEqual(['r_3', 'r_2']);
    expect(await store.countDay('2026-12-28')).toBe(3);
    expect(await store.countSource('s1', '2026-12-28T00:00:00.000Z')).toBe(1);
  });
});

describe('worker', () => {
  const env = (extra: Record<string, unknown> = {}) => ({ DB: fakeD1(), ADMIN_TOKEN: ADMIN, ...extra });
  const crash = JSON.stringify({ schema: 1, kind: 'crash', casemap: '0.0.1', command: 'run', node: '22', platform: 'linux', arch: 'x64', fingerprint: 'abcdef01', error: { name: 'E', message: 'm', stack: 's' } });
  const post = (e: ReturnType<typeof env>, ip: string, body = crash) =>
    worker.fetch(new Request('https://c.example/v1/reports', { method: 'POST', body, headers: { 'cf-connecting-ip': ip, 'content-type': 'application/json' } }), e);

  it('stores reports from Cloudflare\'s client address as a network hash and groups them by source', async () => {
    const e = env();
    expect((await post(e, '203.0.113.7')).status).toBe(201);
    expect((await post(e, '203.0.113.99')).status).toBe(201);
    expect((await post(e, '198.51.100.1')).status).toBe(201);
    const res = await worker.fetch(new Request('https://c.example/v1/groups', { headers: { authorization: `Bearer ${ADMIN}` } }), e);
    const { groups } = (await res.json()) as { groups: { count: number; sources: number; latest: { source: string } }[] };
    // The first two share a /24 network, so they count as one source.
    expect(groups[0]).toMatchObject({ count: 3, sources: 2 });
    expect(groups[0]?.latest.source).toBe(await sourceOf(ADMIN, '198.51.100.1'));
    expect(JSON.stringify(groups)).not.toContain('198.51.100');
  });

  it('refuses to run without an admin token, and checks tokens', async () => {
    expect((await worker.fetch(new Request('https://c.example/healthz'), env({ ADMIN_TOKEN: '' }))).status).toBe(503);
    const e = env({ INGEST_TOKEN: 'ingest-token' });
    expect((await post(e, '1.2.3.4')).status).toBe(401);
    expect((await worker.fetch(new Request('https://c.example/v1/groups', { headers: { authorization: 'Bearer ingest-token' } }), e)).status).toBe(401);
  });

  it('caps one network per day', async () => {
    const e = env();
    const { handle } = await import('../src/core.js');
    const store = new D1Store(e.DB);
    const cfg = { adminToken: ADMIN, limits: { perSourcePerDay: 2, ratePerMinute: 100 } };
    const req = () => new Request('https://c.example/v1/reports', { method: 'POST', body: crash });
    expect((await handle(req(), '10.0.0.1', store, cfg)).status).toBe(201);
    expect((await handle(req(), '10.0.0.2', store, cfg)).status).toBe(201);
    expect((await handle(req(), '10.0.0.3', store, cfg)).status).toBe(429);
    expect((await handle(req(), '10.0.1.3', store, cfg)).status).toBe(201);
  });
});
