import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createKeyProxy, findSecrets } from '../src/key-proxy.js';

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function listen(s: Server): Promise<string> {
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

describe('key proxy', () => {
  it('swaps the placeholder key for the real one, streams the answer back, and limits paths and requests', async () => {
    const seen: Record<string, string | undefined>[] = [];
    const upstream = await listen(createServer((req, res) => {
      seen.push({ path: req.url, key: req.headers['x-api-key'] as string, auth: req.headers['authorization'], version: req.headers['anthropic-version'] as string });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {}\n\n');
      setTimeout(() => res.end('event: message_stop\ndata: {}\n\n'), 20);
    }));
    const proxy = await listen(createKeyProxy({ key: 'sk-ant-real-key-123', upstream, maxRequests: 2 }));
    const call = (path: string) => fetch(`${proxy}${path}`, { method: 'POST', headers: { 'x-api-key': 'placeholder', authorization: 'Bearer nope', 'anthropic-version': '2023-06-01' }, body: '{}' });

    const r = await call('/v1/messages');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n');
    expect(seen[0]).toEqual({ path: '/v1/messages', key: 'sk-ant-real-key-123', auth: undefined, version: '2023-06-01' });
    expect((await call('/v1/files')).status).toBe(403);
    expect((await call('/v1/messages/count_tokens')).status).toBe(200);
    expect((await call('/v1/messages')).status).toBe(429);
    expect(seen).toHaveLength(2);
    const health = (await (await fetch(`${proxy}/healthz`)).json()) as Record<string, unknown>;
    expect(health).toEqual({ ok: true, used: 3, max: 2 });
    expect(JSON.stringify(health)).not.toContain('sk-ant');
  });

  it('answers 502 when the API cannot be reached', async () => {
    const proxy = await listen(createKeyProxy({ key: 'k', upstream: 'http://127.0.0.1:1' }));
    expect((await fetch(`${proxy}/v1/messages`, { method: 'POST', body: '{}' })).status).toBe(502);
  });
});

describe('findSecrets', () => {
  it('finds configured secrets and secret-shaped text', () => {
    expect(findSecrets('nothing here', ['configured-secret-value'])).toEqual([]);
    expect(findSecrets('x configured-secret-value y', ['configured-secret-value'])).toEqual(['a configured secret']);
    expect(findSecrets('key sk-ant-api03-abcdefghijklmnop', [])).toEqual(['an Anthropic API key']);
    expect(findSecrets('ghp_abcdefghijklmnopqrstuvwxyz0123', [])).toEqual(['a GitHub token']);
    expect(findSecrets('anything', ['', 'short'])).toEqual([]);
  });
});
