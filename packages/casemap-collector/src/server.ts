import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AttemptLimiter, handle, type CollectorConfig, type Limits } from './core.js';
import { FileStore } from './store-file.js';

export { STATUSES, validate, validateStatus, type Group, type GroupStatus, type StoredReport } from './core.js';

/** The collector as a Node HTTP server, storing in files (see core.ts for the routes). */

export interface CollectorOptions {
  dataDir: string;
  /** Token clients send as "Authorization: Bearer ..."; without it anyone who knows the URL can post. */
  ingestToken?: string;
  /** Token for reading reports; required, at least 16 characters. */
  adminToken: string;
  maxBodyBytes?: number;
  /** Attempts per sender network per minute. */
  ratePerMinute?: number;
  /** Reports stored per sender network per day. */
  perSourcePerDay?: number;
  /** Reports stored per day, all clients together (protects the disk). */
  maxPerDay?: number;
  /**
   * Behind a reverse proxy on the same machine (Caddy, nginx): take the client address from X-Forwarded-For.
   * Only the last entry, the one that proxy added: a sender can write anything before it.
   */
  trustProxy?: boolean;
  now?: () => Date;
}

export class Collector {
  private readonly store: FileStore;
  private readonly limiter = new AttemptLimiter();
  private readonly config: CollectorConfig;

  constructor(private readonly opts: CollectorOptions) {
    if (!opts.adminToken || opts.adminToken.length < 16) throw new Error('The admin token must be at least 16 characters');
    this.store = new FileStore(opts.dataDir);
    const limits: Partial<Limits> = {};
    if (opts.maxBodyBytes !== undefined) limits.maxBodyBytes = opts.maxBodyBytes;
    if (opts.ratePerMinute !== undefined) limits.ratePerMinute = opts.ratePerMinute;
    if (opts.perSourcePerDay !== undefined) limits.perSourcePerDay = opts.perSourcePerDay;
    if (opts.maxPerDay !== undefined) limits.maxPerDay = opts.maxPerDay;
    this.config = { adminToken: opts.adminToken, limits, ...(opts.ingestToken ? { ingestToken: opts.ingestToken } : {}) };
  }

  get count(): number {
    return this.store.count;
  }

  server(): Server {
    return createServer((req, res) => {
      this.serve(req, res).catch(() => send(res, 500, '{"error":"internal error"}'));
    });
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const max = Math.max(this.config.limits?.maxBodyBytes ?? 32 * 1024, 8 * 1024);
    const body = req.method === 'POST' ? await readBody(req, max) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    headers.delete('content-length');
    if (body?.tooLarge) headers.set('content-length', String(body.size));
    const request = new Request(`http://collector${req.url ?? '/'}`, {
      method: req.method ?? 'GET', headers,
      ...(body && !body.tooLarge ? { body: body.text } : {}),
    });
    const response = await handle(request, this.clientIp(req), this.store, this.config, { now: this.opts.now ? this.opts.now() : new Date(), limiter: this.limiter });
    send(res, response.status, await response.text());
  }

  private clientIp(req: IncomingMessage): string {
    if (this.opts.trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      const last = (Array.isArray(xff) ? xff.join(',') : xff)?.split(',').pop()?.trim();
      if (last) return last;
    }
    return req.socket.remoteAddress ?? 'unknown';
  }
}

/** Reads the body; above `max` it keeps reading (so the client gets a clean 413) but drops the data. */
function readBody(req: IncomingMessage, max: number): Promise<{ text: string; size: number; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max * 32) req.destroy();
      else if (size <= max) chunks.push(c);
    });
    req.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), size, tooLarge: size > max }));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: string): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
  res.end(body);
}
