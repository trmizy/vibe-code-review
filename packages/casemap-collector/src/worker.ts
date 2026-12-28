import { AttemptLimiter, handle, json, type CollectorConfig } from './core.js';
import { D1Store, type D1Database } from './store-d1.js';

/**
 * The collector on Cloudflare Workers with D1 (free plan). Deploy: see the README.
 * Secrets (wrangler secret put): ADMIN_TOKEN, and INGEST_TOKEN if you want one.
 */

interface Env {
  DB: D1Database;
  ADMIN_TOKEN?: string;
  INGEST_TOKEN?: string;
}

const limiter = new AttemptLimiter();

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16) return json(503, { error: 'collector not configured: set the ADMIN_TOKEN secret' });
    const config: CollectorConfig = { adminToken: env.ADMIN_TOKEN, ...(env.INGEST_TOKEN ? { ingestToken: env.INGEST_TOKEN } : {}) };
    // Cloudflare sets CF-Connecting-IP itself; a client cannot choose it.
    const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
    try {
      return await handle(req, ip, new D1Store(env.DB), config, { limiter });
    } catch {
      return json(500, { error: 'internal error' });
    }
  },
};
