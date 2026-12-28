import { createServer, type IncomingMessage, type Server } from 'node:http';

/**
 * Holds the Anthropic API key for the crash-fix workflow so that Claude Code never has it.
 * Claude Code talks to http://127.0.0.1:<port> with a placeholder key; this proxy replaces the key
 * and forwards to the API. The workflow runs it as root, so the model, and the tests it writes,
 * running as the normal user, cannot read the key from the proxy's memory or environment.
 * It forwards only /v1/messages requests, and at most `maxRequests` per run.
 */

export interface KeyProxyOptions {
  key: string;
  upstream?: string;
  maxRequests?: number;
  log?: (line: string) => void;
}

const DROP_REQUEST = new Set(['host', 'connection', 'content-length', 'x-api-key', 'authorization', 'accept-encoding', 'proxy-authorization']);
const DROP_RESPONSE = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection']);

function readAll(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createKeyProxy(opts: KeyProxyOptions): Server {
  const upstream = (opts.upstream ?? 'https://api.anthropic.com').replace(/\/+$/, '');
  const max = opts.maxRequests ?? 300;
  let used = 0;
  return createServer((req, res) => {
    void (async () => {
      const path = req.url ?? '/';
      if (req.method === 'GET' && path === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, used, max }));
        return;
      }
      if (!/^\/v1\/messages(\/count_tokens)?(\?|$)/.test(path)) {
        res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'only /v1/messages goes through this proxy' } }));
        return;
      }
      if (++used > max) {
        res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: `this run may make at most ${max} requests` } }));
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !DROP_REQUEST.has(k)) headers.set(k, v);
      headers.set('x-api-key', opts.key);
      headers.set('accept-encoding', 'identity');
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readAll(req);
      const up = await fetch(`${upstream}${path}`, { method: req.method ?? 'POST', headers, ...(body ? { body } : {}) });
      const out: Record<string, string> = {};
      up.headers.forEach((v, k) => {
        if (!DROP_RESPONSE.has(k)) out[k] = v;
      });
      res.writeHead(up.status, out);
      if (up.body) for await (const chunk of up.body) res.write(chunk);
      res.end();
      opts.log?.(`${req.method} ${path.split('?')[0]} -> ${up.status} (${used}/${max})`);
    })().catch((e: unknown) => {
      opts.log?.(`upstream error: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'proxy could not reach the API' } }));
    });
  });
}

/** Finds secrets (exact values given) or secret-shaped text (API keys, GitHub tokens) in a text. */
export function findSecrets(text: string, exact: string[]): string[] {
  const found: string[] = [];
  for (const s of exact) if (s.length >= 8 && text.includes(s)) found.push('a configured secret');
  if (/sk-ant-[A-Za-z0-9_-]{10,}/.test(text)) found.push('an Anthropic API key');
  if (/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/.test(text)) found.push('a GitHub token');
  return found;
}
