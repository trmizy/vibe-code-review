/**
 * The collector without a runtime: routes, checks and limits, written against the Fetch API
 * (Request / Response, Web Crypto) so the same code runs on Node (server.ts) and on Cloudflare
 * Workers (worker.ts). Storage is behind the Store interface (store-file.ts, store-d1.ts).
 *
 * - POST /v1/reports      store one report (ingest token if configured)
 * - GET  /v1/reports      newest reports, filter by kind or fingerprint (admin token)
 * - GET  /v1/groups       reports grouped by fingerprint, with status and distinct sources (admin token)
 * - POST /v1/status       record what was done about a group (admin token)
 * - GET  /healthz
 *
 * Only the known report fields are kept. No IP address is stored: each report carries a "source",
 * a keyed hash of the sender's network (/24 for IPv4, /48 for IPv6). It lets the collector count how
 * many different networks hit the same bug, and limit how fast one network can post, without keeping
 * addresses. Whoever holds the key could test candidate networks against it, so it is pseudonymous,
 * not anonymous; the key is derived from the admin token and never leaves the collector.
 */

export interface StoredReport {
  id: string;
  receivedAt: string;
  kind: 'crash' | 'feedback';
  /** Which tool sent it; absent means casemap. CodeMap (the VS Code extension) puts "codemap@<version>" in "casemap". */
  product?: 'codemap';
  casemap: string;
  command: string;
  node: string;
  platform: string;
  arch: string;
  fingerprint: string;
  /** Keyed hash of the sender's network; see the comment at the top. */
  source?: string;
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
  kind: StoredReport['kind'];
  fingerprint: string;
  count: number;
  /** Different sender networks that sent this group (see the comment at the top). */
  sources: number;
  firstSeen: string;
  lastSeen: string;
  versions: string[];
  platforms: string[];
  latest: StoredReport;
  status?: GroupStatus;
}

export interface Store {
  add(r: StoredReport): Promise<void>;
  list(kind: string | null, fingerprint: string | null, limit: number): Promise<StoredReport[]>;
  groups(kind: string | null): Promise<Group[]>;
  setStatus(fingerprint: string, value: GroupStatus): Promise<void>;
  /** Reports stored on this UTC day (YYYY-MM-DD). */
  countDay(day: string): Promise<number>;
  /** Reports from this source received at or after `since` (ISO time). */
  countSource(source: string, since: string): Promise<number>;
}

export interface Limits {
  /** Bytes per report body. */
  maxBodyBytes: number;
  /** Reports per source network per minute. */
  ratePerMinute: number;
  /** Reports per source network per day: one network cannot fill the store. */
  perSourcePerDay: number;
  /** Reports per day from everyone together (protects storage and free-tier quotas). */
  maxPerDay: number;
}

export const DEFAULT_LIMITS: Limits = { maxBodyBytes: 32 * 1024, ratePerMinute: 10, perSourcePerDay: 200, maxPerDay: 5000 };

export interface CollectorConfig {
  adminToken: string;
  ingestToken?: string;
  limits?: Partial<Limits>;
}

const FIELD = { short: 64, name: 200, text: 4000 };

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' };

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}

/** Compares without leaking, through timing, how much of the token was right. */
export function sameSecret(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ (b[i] as number);
  return diff === 0 && expected.length > 0;
}

function bearer(req: Request): string {
  const h = req.headers.get('authorization') ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

/** The network part of an address: a.b.c for IPv4, the first three groups for IPv6. */
export function networkOf(ip: string): string {
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}`;
  const head = ip.split('::')[0] ?? '';
  return head.split(':').slice(0, 3).join(':').toLowerCase() || 'unknown';
}

async function hmacHex(key: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(text)));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sourceOf(adminToken: string, ip: string): Promise<string> {
  const key = await hmacHex(adminToken, 'casemap-collector source key v1');
  return (await hmacHex(key, networkOf(ip))).slice(0, 16);
}

function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return `r_${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

/** Keeps only the known fields, with length limits. Returns an error text when the report is unusable. */
export function validate(raw: unknown): Omit<StoredReport, 'id' | 'receivedAt'> | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'report must be a JSON object';
  const r = raw as Record<string, unknown>;
  if (r['schema'] !== 1) return 'unsupported schema';
  if (r['kind'] !== 'crash' && r['kind'] !== 'feedback') return 'kind must be crash or feedback';
  const str = (k: string, max: number): string | undefined => (typeof r[k] === 'string' ? (r[k] as string).slice(0, max) : undefined);
  const fingerprint = str('fingerprint', FIELD.short);
  if (!fingerprint || !/^[0-9a-f]{8,64}$/.test(fingerprint)) return 'fingerprint must be hex';
  const out: Omit<StoredReport, 'id' | 'receivedAt'> = {
    kind: r['kind'],
    casemap: str('casemap', FIELD.short) ?? '?',
    command: str('command', FIELD.short) ?? '?',
    node: str('node', FIELD.short) ?? '?',
    platform: str('platform', FIELD.short) ?? '?',
    arch: str('arch', FIELD.short) ?? '?',
    fingerprint,
  };
  if (r['product'] === 'codemap') {
    out.product = 'codemap';
    if (!out.casemap.startsWith('codemap@')) out.casemap = `codemap@${out.casemap}`.slice(0, FIELD.short);
  } else if (r['product'] !== undefined && r['product'] !== 'casemap') return 'unknown product';
  if (r['kind'] === 'crash') {
    const e = r['error'];
    if (typeof e !== 'object' || e === null) return 'a crash report needs "error"';
    const er = e as Record<string, unknown>;
    const s = (k: string, max: number): string => (typeof er[k] === 'string' ? (er[k] as string).slice(0, max) : '');
    out.error = { name: s('name', FIELD.name), message: s('message', FIELD.text), stack: s('stack', FIELD.text) };
  } else {
    const message = str('message', FIELD.text);
    if (!message?.trim()) return 'feedback needs "message"';
    out.message = message;
  }
  return out;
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
  const value: GroupStatus = { status: status as GroupStatus['status'], version: version.slice(0, FIELD.short), at: now.toISOString() };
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

/** Reads at most `max` bytes of the body; undefined when it is larger. */
async function readLimited(req: Request, max: number): Promise<string | undefined> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > max) return undefined;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  return new TextDecoder().decode(all);
}

/**
 * Counts attempts (valid or not) per source per minute, in memory. On Node there is one per server;
 * on Workers one per isolate, so it slows a flood down but the per-day limits below are the real cap.
 */
export class AttemptLimiter {
  private readonly hits = new Map<string, { minute: number; count: number }>();

  /** True when this attempt is over the limit. */
  over(key: string, now: Date, max: number): boolean {
    const minute = Math.floor(now.getTime() / 60_000);
    const h = this.hits.get(key);
    if (!h || h.minute !== minute) {
      if (this.hits.size > 10_000) this.hits.clear();
      this.hits.set(key, { minute, count: 1 });
      return false;
    }
    return ++h.count > max;
  }
}

/** Handles one request. `ip` is the sender's address as the platform reports it. */
export async function handle(req: Request, ip: string, store: Store, config: CollectorConfig, opts: { now?: Date; limiter?: AttemptLimiter } = {}): Promise<Response> {
  const now = opts.now ?? new Date();
  const limits = { ...DEFAULT_LIMITS, ...config.limits };
  const url = new URL(req.url);
  const admin = (): boolean => sameSecret(bearer(req), config.adminToken);

  if (req.method === 'GET' && url.pathname === '/healthz') return json(200, { ok: true });

  if (req.method === 'POST' && url.pathname === '/v1/reports') {
    if (config.ingestToken && !sameSecret(bearer(req), config.ingestToken)) return json(401, { error: 'ingest token required' });
    const source = await sourceOf(config.adminToken, ip);
    const day = now.toISOString().slice(0, 10);
    if (opts.limiter?.over(source, now, limits.ratePerMinute)) return json(429, { error: 'too many reports, try later' });
    if ((await store.countSource(source, `${day}T00:00:00.000Z`)) >= limits.perSourcePerDay) return json(429, { error: 'daily limit for this network reached' });
    if ((await store.countDay(day)) >= limits.maxPerDay) return json(429, { error: 'daily limit reached' });
    const body = await readLimited(req, limits.maxBodyBytes);
    if (body === undefined) return json(413, { error: 'report too large' });
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return json(400, { error: 'body is not JSON' });
    }
    const checked = validate(raw);
    if (typeof checked === 'string') return json(400, { error: checked });
    const report: StoredReport = { id: randomId(), receivedAt: now.toISOString(), ...checked, source };
    await store.add(report);
    return json(201, { id: report.id });
  }

  if (req.method === 'GET' && (url.pathname === '/v1/reports' || url.pathname === '/v1/groups')) {
    if (!admin()) return json(401, { error: 'admin token required' });
    if (url.pathname === '/v1/groups') return json(200, { groups: await store.groups(url.searchParams.get('kind')) });
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 500);
    return json(200, { reports: await store.list(url.searchParams.get('kind'), url.searchParams.get('fingerprint'), limit) });
  }

  if (req.method === 'POST' && url.pathname === '/v1/status') {
    if (!admin()) return json(401, { error: 'admin token required' });
    const body = await readLimited(req, 8 * 1024);
    let raw: unknown;
    try {
      raw = JSON.parse(body ?? '');
    } catch {
      return json(400, { error: 'body must be JSON, at most 8 KB' });
    }
    const st = validateStatus(raw, now);
    if (typeof st === 'string') return json(400, { error: st });
    await store.setStatus(st.fingerprint, st.value);
    return json(200, { ok: true });
  }

  return json(404, { error: 'not found' });
}

/** Groups reports in memory (used by the file store, and to check the D1 store in tests). */
export function groupReports(reports: StoredReport[], status: Map<string, GroupStatus>, kind: string | null): Group[] {
  const map = new Map<string, Group & { sourceSet: Set<string> }>();
  for (const r of reports) {
    if (kind && r.kind !== kind) continue;
    const key = `${r.kind}:${r.fingerprint}`;
    let g = map.get(key);
    if (!g) {
      g = { kind: r.kind, fingerprint: r.fingerprint, count: 0, sources: 0, firstSeen: r.receivedAt, lastSeen: r.receivedAt, versions: [], platforms: [], latest: r, sourceSet: new Set() };
      map.set(key, g);
    }
    g.count++;
    if (r.receivedAt >= g.lastSeen) {
      g.lastSeen = r.receivedAt;
      g.latest = r;
    }
    if (r.receivedAt < g.firstSeen) g.firstSeen = r.receivedAt;
    if (!g.versions.includes(r.casemap)) g.versions.push(r.casemap);
    if (!g.platforms.includes(r.platform)) g.platforms.push(r.platform);
    g.sourceSet.add(r.source ?? `legacy:${r.id}`);
  }
  return [...map.values()]
    .map(({ sourceSet, ...g }) => {
      const out: Group = { ...g, sources: sourceSet.size };
      const st = status.get(g.fingerprint);
      if (st) out.status = st;
      return out;
    })
    .sort((a, b) => b.count - a.count || (a.lastSeen < b.lastSeen ? 1 : -1));
}
