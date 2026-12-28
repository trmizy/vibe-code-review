import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';

/**
 * Collector for casemap crash reports and feedback.
 *
 * - POST /v1/reports      store one report (ingest token if configured)
 * - GET  /v1/reports      newest reports, filter by kind or fingerprint (admin token)
 * - GET  /v1/groups       reports grouped by fingerprint: count, first and last seen, versions, status (admin token)
 * - POST /v1/status       record what was done about a group: PR opened, needs a person, ignored (admin token)
 * - GET  /healthz
 *
 * Reports are appended to one JSONL file per day in the data folder. Only the known fields are
 * kept (anything else a client sends is dropped), and no IP address is stored.
 */

export interface CollectorOptions {
  dataDir: string;
  /** Token clients send as "Authorization: Bearer ..."; without it anyone who knows the URL can post. */
  ingestToken?: string;
  /** Token for reading reports; required, at least 16 characters. */
  adminToken: string;
  maxBodyBytes?: number;
  /** Reports per client IP per minute. */
  ratePerMinute?: number;
  /** Reports stored per day, all clients together (protects the disk). */
  maxPerDay?: number;
  now?: () => Date;
}

export interface StoredReport {
  id: string;
  receivedAt: string;
  kind: 'crash' | 'feedback';
  casemap: string;
  command: string;
  node: string;
  platform: string;
  arch: string;
  fingerprint: string;
  error?: { name: string; message: string; stack: string };
  message?: string;
}

export const STATUSES = ['pr-open', 'needs-human', 'not-reproducible', 'ignored'] as const;

/** What was done about a group of reports, so the fixing job does not redo it every day. */
export interface GroupStatus {
  status: (typeof STATUSES)[number];
  /** casemap version current when the status was set; newer versions crashing again reopen the group. */
  version: string;
  at: string;
  url?: string;
  note?: string;
}

export interface Group {
  status?: GroupStatus;
  kind: StoredReport['kind'];
  fingerprint: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  versions: string[];
  platforms: string[];
  latest: StoredReport;
}

const LIMITS = { short: 64, name: 200, text: 4000 };

export class Collector {
  private readonly reports: StoredReport[] = [];
  private readonly rate = new Map<string, { start: number; count: number }>();
  private readonly perDay = new Map<string, number>();
  private readonly status = new Map<string, GroupStatus>();

  constructor(private readonly opts: CollectorOptions) {
    if (!opts.adminToken || opts.adminToken.length < 16) throw new Error('The admin token must be at least 16 characters');
    mkdirSync(opts.dataDir, { recursive: true });
    for (const f of readdirSync(opts.dataDir).filter((n) => /^reports-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()) {
      for (const line of readFileSync(join(opts.dataDir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as StoredReport;
          this.reports.push(r);
          const day = r.receivedAt.slice(0, 10);
          this.perDay.set(day, (this.perDay.get(day) ?? 0) + 1);
        } catch {
          // A torn last line after a crash: skip it.
        }
      }
    }
    const statusFile = join(opts.dataDir, 'status.json');
    if (existsSync(statusFile)) {
      try {
        for (const [fp, st] of Object.entries(JSON.parse(readFileSync(statusFile, 'utf8')) as Record<string, GroupStatus>)) this.status.set(fp, st);
      } catch {
        // Unreadable status file: start without statuses rather than refuse to run.
      }
    }
  }

  get count(): number {
    return this.reports.length;
  }

  server(): Server {
    return createServer((req, res) => {
      this.handle(req, res).catch(() => send(res, 500, { error: 'internal error' }));
    });
  }

  private now(): Date {
    return this.opts.now ? this.opts.now() : new Date();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://collector');
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (url.pathname === '/v1/reports' && req.method === 'POST') return this.ingest(req, res);
    if (url.pathname === '/v1/status' && req.method === 'POST') {
      if (!tokenMatches(req, this.opts.adminToken)) return send(res, 401, { error: 'admin token required' });
      let raw: unknown;
      try {
        raw = JSON.parse(await readBody(req, 8 * 1024));
      } catch {
        return send(res, 400, { error: 'body must be JSON, at most 8 KB' });
      }
      const st = validateStatus(raw, this.now());
      if (typeof st === 'string') return send(res, 400, { error: st });
      this.setStatus(st.fingerprint, st.value);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && (url.pathname === '/v1/reports' || url.pathname === '/v1/groups')) {
      if (!tokenMatches(req, this.opts.adminToken)) return send(res, 401, { error: 'admin token required' });
      return url.pathname === '/v1/groups' ? send(res, 200, { groups: this.groups(url.searchParams.get('kind')) }) : send(res, 200, { reports: this.list(url.searchParams) });
    }
    return send(res, 404, { error: 'not found' });
  }

  private async ingest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.opts.ingestToken && !tokenMatches(req, this.opts.ingestToken)) return send(res, 401, { error: 'ingest token required' });
    const ip = req.socket.remoteAddress ?? '?';
    const minute = Math.floor(this.now().getTime() / 60000);
    const r = this.rate.get(ip);
    if (!r || r.start !== minute) this.rate.set(ip, { start: minute, count: 1 });
    else if (++r.count > (this.opts.ratePerMinute ?? 30)) return send(res, 429, { error: 'too many reports, try later' });
    const day = this.now().toISOString().slice(0, 10);
    if ((this.perDay.get(day) ?? 0) >= (this.opts.maxPerDay ?? 5000)) return send(res, 429, { error: 'daily limit reached' });

    let body: string;
    try {
      body = await readBody(req, this.opts.maxBodyBytes ?? 32 * 1024);
    } catch {
      return send(res, 413, { error: 'report too large' });
    }
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return send(res, 400, { error: 'body is not JSON' });
    }
    const checked = validate(raw);
    if (typeof checked === 'string') return send(res, 400, { error: checked });
    const report: StoredReport = { id: `r_${randomBytes(6).toString('hex')}`, receivedAt: this.now().toISOString(), ...checked };
    appendFileSync(join(this.opts.dataDir, `reports-${day}.jsonl`), JSON.stringify(report) + '\n', 'utf8');
    this.reports.push(report);
    this.perDay.set(day, (this.perDay.get(day) ?? 0) + 1);
    return send(res, 201, { id: report.id });
  }

  setStatus(fingerprint: string, value: GroupStatus): void {
    this.status.set(fingerprint, value);
    const file = join(this.opts.dataDir, 'status.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(this.status), null, 2), 'utf8');
    renameSync(`${file}.tmp`, file);
  }

  list(params: URLSearchParams): StoredReport[] {
    const kind = params.get('kind');
    const fp = params.get('fingerprint');
    const limit = Math.min(Math.max(Number(params.get('limit') ?? 50) || 50, 1), 500);
    return this.reports.filter((r) => (!kind || r.kind === kind) && (!fp || r.fingerprint === fp)).slice(-limit).reverse();
  }

  groups(kind: string | null): Group[] {
    const map = new Map<string, Group>();
    for (const r of this.reports) {
      if (kind && r.kind !== kind) continue;
      const key = `${r.kind}:${r.fingerprint}`;
      const g = map.get(key);
      if (!g) {
        map.set(key, { kind: r.kind, fingerprint: r.fingerprint, count: 1, firstSeen: r.receivedAt, lastSeen: r.receivedAt, versions: [r.casemap], platforms: [r.platform], latest: r });
        continue;
      }
      g.count++;
      g.lastSeen = r.receivedAt;
      g.latest = r;
      if (!g.versions.includes(r.casemap)) g.versions.push(r.casemap);
      if (!g.platforms.includes(r.platform)) g.platforms.push(r.platform);
    }
    for (const g of map.values()) {
      const st = this.status.get(g.fingerprint);
      if (st) g.status = st;
    }
    return [...map.values()].sort((a, b) => b.count - a.count || (a.lastSeen < b.lastSeen ? 1 : -1));
  }
}

export function validateStatus(raw: unknown, now: Date): { fingerprint: string; value: GroupStatus } | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'status must be a JSON object';
  const r = raw as Record<string, unknown>;
  const fp = r['fingerprint'];
  if (typeof fp !== 'string' || !/^[0-9a-f]{8,64}$/.test(fp)) return 'fingerprint must be hex';
  const status = r['status'];
  if (typeof status !== 'string' || !(STATUSES as readonly string[]).includes(status)) return `status must be one of ${STATUSES.join(', ')}`;
  const version = r['version'];
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+/.test(version)) return 'version must look like 1.2.3';
  const value: GroupStatus = { status: status as GroupStatus['status'], version: version.slice(0, LIMITS.short), at: now.toISOString() };
  const url = r['url'];
  if (url !== undefined) {
    if (typeof url !== 'string' || !/^https:\/\/\S+$/.test(url) || url.length > 300) return 'url must be an https link';
    value.url = url;
  }
  const note = r['note'];
  if (note !== undefined) {
    if (typeof note !== 'string') return 'note must be text';
    value.note = note.slice(0, 1000);
  }
  return { fingerprint: fp, value };
}

/** Keeps only the known fields, with length limits. Returns an error text when the report is unusable. */
export function validate(raw: unknown): Omit<StoredReport, 'id' | 'receivedAt'> | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'report must be a JSON object';
  const r = raw as Record<string, unknown>;
  if (r['schema'] !== 1) return 'unsupported schema';
  if (r['kind'] !== 'crash' && r['kind'] !== 'feedback') return 'kind must be crash or feedback';
  const str = (k: string, max: number): string | undefined => (typeof r[k] === 'string' ? (r[k] as string).slice(0, max) : undefined);
  const fingerprint = str('fingerprint', LIMITS.short);
  if (!fingerprint || !/^[0-9a-f]{8,64}$/.test(fingerprint)) return 'fingerprint must be hex';
  const out: Omit<StoredReport, 'id' | 'receivedAt'> = {
    kind: r['kind'],
    casemap: str('casemap', LIMITS.short) ?? '?',
    command: str('command', LIMITS.short) ?? '?',
    node: str('node', LIMITS.short) ?? '?',
    platform: str('platform', LIMITS.short) ?? '?',
    arch: str('arch', LIMITS.short) ?? '?',
    fingerprint,
  };
  if (r['kind'] === 'crash') {
    const e = r['error'];
    if (typeof e !== 'object' || e === null) return 'a crash report needs "error"';
    const er = e as Record<string, unknown>;
    const s = (k: string, max: number): string => (typeof er[k] === 'string' ? (er[k] as string).slice(0, max) : '');
    out.error = { name: s('name', LIMITS.name), message: s('message', LIMITS.text), stack: s('stack', LIMITS.text) };
  } else {
    const message = str('message', LIMITS.text);
    if (!message?.trim()) return 'feedback needs "message"';
    out.message = message;
  }
  return out;
}

function tokenMatches(req: IncomingMessage, expected: string): boolean {
  const header = req.headers['authorization'];
  const given = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      // Over the limit: stop keeping data but read on, so the client gets a clean 413.
      // Far over it: drop the connection.
      if (size > max * 32) req.destroy();
      else if (size <= max) chunks.push(c);
    });
    req.on('end', () => (size > max ? reject(new Error('too large')) : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

