import type { Group, GroupStatus, Store, StoredReport } from './core.js';

/**
 * Store on Cloudflare D1 (SQLite). Only the parts of the D1 API used here are typed, so the
 * package needs no Cloudflare dependency. Tables: see schema.sql.
 */

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL,
  casemap TEXT NOT NULL,
  platform TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_group ON reports (kind, fingerprint, received_at);
CREATE INDEX IF NOT EXISTS reports_day ON reports (day);
CREATE INDEX IF NOT EXISTS reports_source ON reports (source, received_at);
CREATE TABLE IF NOT EXISTS status (
  fingerprint TEXT PRIMARY KEY,
  body TEXT NOT NULL
);
`;

const MAX_GROUPS = 200;

export class D1Store implements Store {
  constructor(private readonly db: D1Database) {}

  async add(r: StoredReport): Promise<void> {
    await this.db
      .prepare('INSERT INTO reports (id, received_at, day, kind, fingerprint, source, casemap, platform, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(r.id, r.receivedAt, r.receivedAt.slice(0, 10), r.kind, r.fingerprint, r.source ?? '', r.casemap, r.platform, JSON.stringify(r))
      .run();
  }

  async list(kind: string | null, fingerprint: string | null, limit: number): Promise<StoredReport[]> {
    const { results } = await this.db
      .prepare('SELECT body FROM reports WHERE (?1 IS NULL OR kind = ?1) AND (?2 IS NULL OR fingerprint = ?2) ORDER BY received_at DESC LIMIT ?3')
      .bind(kind, fingerprint, limit)
      .all<{ body: string }>();
    return results.map((r) => JSON.parse(r.body) as StoredReport);
  }

  async groups(kind: string | null): Promise<Group[]> {
    const { results: heads } = await this.db
      .prepare(`SELECT kind, fingerprint, COUNT(*) AS n, COUNT(DISTINCT source) AS sources, MIN(received_at) AS first_seen, MAX(received_at) AS last_seen
                FROM reports WHERE (?1 IS NULL OR kind = ?1) GROUP BY kind, fingerprint ORDER BY n DESC, last_seen DESC LIMIT ${MAX_GROUPS}`)
      .bind(kind)
      .all<{ kind: Group['kind']; fingerprint: string; n: number; sources: number; first_seen: string; last_seen: string }>();
    if (heads.length === 0) return [];
    const { results: kinds } = await this.db
      .prepare('SELECT DISTINCT kind, fingerprint, casemap, platform FROM reports WHERE (?1 IS NULL OR kind = ?1)')
      .bind(kind)
      .all<{ kind: string; fingerprint: string; casemap: string; platform: string }>();
    const { results: latest } = await this.db
      .prepare(`SELECT kind, fingerprint, body FROM (
                  SELECT kind, fingerprint, body, ROW_NUMBER() OVER (PARTITION BY kind, fingerprint ORDER BY received_at DESC) AS rn
                  FROM reports WHERE (?1 IS NULL OR kind = ?1)
                ) WHERE rn = 1`)
      .bind(kind)
      .all<{ kind: string; fingerprint: string; body: string }>();
    const { results: statuses } = await this.db.prepare('SELECT fingerprint, body FROM status').all<{ fingerprint: string; body: string }>();
    const key = (k: string, f: string): string => `${k}:${f}`;
    const latestBy = new Map(latest.map((r) => [key(r.kind, r.fingerprint), JSON.parse(r.body) as StoredReport]));
    const statusBy = new Map(statuses.map((s) => [s.fingerprint, JSON.parse(s.body) as GroupStatus]));
    const versions = new Map<string, string[]>();
    const platforms = new Map<string, string[]>();
    for (const r of kinds) {
      const k = key(r.kind, r.fingerprint);
      const v = versions.get(k) ?? [];
      if (!v.includes(r.casemap)) v.push(r.casemap);
      versions.set(k, v);
      const p = platforms.get(k) ?? [];
      if (!p.includes(r.platform)) p.push(r.platform);
      platforms.set(k, p);
    }
    return heads.flatMap((h) => {
      const k = key(h.kind, h.fingerprint);
      const last = latestBy.get(k);
      if (!last) return [];
      const g: Group = {
        kind: h.kind, fingerprint: h.fingerprint, count: Number(h.n), sources: Number(h.sources), firstSeen: h.first_seen, lastSeen: h.last_seen,
        versions: versions.get(k) ?? [], platforms: platforms.get(k) ?? [], latest: last,
      };
      const st = statusBy.get(h.fingerprint);
      if (st) g.status = st;
      return [g];
    });
  }

  async setStatus(fingerprint: string, value: GroupStatus): Promise<void> {
    await this.db
      .prepare('INSERT INTO status (fingerprint, body) VALUES (?, ?) ON CONFLICT (fingerprint) DO UPDATE SET body = excluded.body')
      .bind(fingerprint, JSON.stringify(value))
      .run();
  }

  async countDay(day: string): Promise<number> {
    const r = await this.db.prepare('SELECT COUNT(*) AS n FROM reports WHERE day = ?').bind(day).first<{ n: number }>();
    return Number(r?.n ?? 0);
  }

  async countSource(source: string, since: string): Promise<number> {
    const r = await this.db.prepare('SELECT COUNT(*) AS n FROM reports WHERE source = ? AND received_at >= ?').bind(source, since).first<{ n: number }>();
    return Number(r?.n ?? 0);
  }
}
