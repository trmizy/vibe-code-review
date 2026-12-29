import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { checkTrace } from '../src/criteria.js';
import { parseCompletion, Recorder, recordingProvider, toolResultsOf } from '../src/record.js';
import type { Provider } from '../src/providers/index.js';

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

const servers: Server[] = [];
const recorders: Recorder[] = [];

afterEach(async () => {
  for (const r of recorders.splice(0)) await r.stop();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(() => r(undefined)));
  }
});

/** A fake model server; returns its address and what it received. */
async function upstream(handler: Handler): Promise<{ url: string; seen: { path: string; auth?: string; body: string }[] }> {
  const seen: { path: string; auth?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (d: string) => (body += d)).on('end', () => {
      seen.push({ path: req.url ?? '', body, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) });
      handler(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function recorder(up: string): Promise<{ rec: Recorder; url: string }> {
  const rec = new Recorder({ upstream: up, port: 0, host: '127.0.0.1', settleMs: 0 }, 5000);
  recorders.push(rec);
  return { rec, url: await rec.start() };
}

const json = (res: ServerResponse, v: unknown): void => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(v));
};

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
}

describe('record: listening between an app and its model', () => {
  it('records an OpenAI tool loop: model, the tool with its arguments and result, model again', async () => {
    let turn = 0;
    const up = await upstream((_req, _body, res) => {
      turn++;
      if (turn === 1) {
        json(res, { model: 'qwen3', choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search', arguments: '{"lang":"vi","q":"đau lưng"}' } }] } }] });
      } else json(res, { model: 'qwen3', choices: [{ message: { role: 'assistant', content: 'Nghỉ ngơi và chườm ấm.' } }] });
    });
    const { rec, url } = await recorder(up.url);
    rec.begin();
    const first = await post(`${url}/v1/chat/completions`, { model: 'qwen3', messages: [{ role: 'user', content: 'đau lưng' }] }, { authorization: 'Bearer sk-test-not-real-123456' });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.text).choices[0].message.tool_calls[0].function.name).toBe('search');
    await post(`${url}/v1/chat/completions`, {
      model: 'qwen3',
      messages: [
        { role: 'user', content: 'đau lưng' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '3 bài viết' },
      ],
    });
    const steps = rec.end();
    expect(steps.map((s) => s.name)).toEqual(['model', 'search', 'model']);
    expect(steps[1]).toMatchObject({ type: 'tool', input: '{"lang":"vi","q":"đau lưng"}', output: '3 bài viết' });
    expect(steps[2]?.output).toBe('Nghỉ ngơi và chườm ấm.');
    // The key reaches the model server and stays out of the trace.
    expect(up.seen[0]).toMatchObject({ path: '/v1/chat/completions', auth: 'Bearer sk-test-not-real-123456' });
    expect(JSON.stringify(steps)).not.toContain('sk-test');
    expect(checkTrace({ kind: 'calledWith', calls: [{ name: 'search', args: { lang: 'vi' } }] }, steps).pass).toBe(true);
    expect(checkTrace({ kind: 'maxCalls', limits: [{ name: 'model', max: 1 }] }, steps).pass).toBe(false);
  });

  it('passes a stream through unchanged and reads the tool call from its pieces', async () => {
    const chunks = [
      { model: 'gpt-x', choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c9', function: { name: 'getUserFitnessContext', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"user' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'Id":7}' } }] } }] },
    ];
    const sse = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
    const up = await upstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse);
    });
    const { rec, url } = await recorder(up.url);
    rec.begin();
    const got = await post(`${url}/v1/chat/completions`, { model: 'gpt-x', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    expect(got.text).toBe(sse);
    const steps = rec.end();
    expect(steps.map((s) => s.name)).toEqual(['model', 'getUserFitnessContext']);
    expect(steps[1]?.input).toBe('{"userId":7}');
  });

  it('reads Anthropic streams and Ollama /api/chat lines', async () => {
    const anthropic = [
      { type: 'message_start', message: { model: 'claude-x' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Để tôi xem.' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'book', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"slot":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"9h"}' } },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const a = parseCompletion(anthropic, 'text/event-stream');
    expect(a).toMatchObject({ model: 'claude-x', text: 'Để tôi xem.', toolCalls: [{ id: 'tu1', name: 'book', input: '{"slot":"9h"}' }] });

    const ollama = [
      { model: 'qwen3', message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'macros', arguments: { food: 'trứng', qty: 2 } } }] }, done: false },
      { model: 'qwen3', message: { role: 'assistant', content: '' }, done: true },
    ].map((l) => JSON.stringify(l)).join('\n');
    const up = await upstream((_req, body, res) => {
      const msgs = (JSON.parse(body) as { messages: unknown[] }).messages;
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(msgs.length === 1 ? ollama : JSON.stringify({ model: 'qwen3', message: { role: 'assistant', content: '2 trứng: 12g đạm' }, done: true }));
    });
    const { rec, url } = await recorder(up.url);
    rec.begin();
    await post(`${url}/api/chat`, { model: 'qwen3', messages: [{ role: 'user', content: '2 trứng' }] });
    await post(`${url}/api/chat`, { model: 'qwen3', messages: [{ role: 'user', content: '2 trứng' }, { role: 'assistant', content: '' }, { role: 'tool', tool_name: 'macros', content: '{"protein":12}' }] });
    const steps = rec.end();
    expect(steps.map((s) => s.name)).toEqual(['model', 'macros', 'model']);
    expect(steps[1]).toMatchObject({ input: '{"food":"trứng","qty":2}', output: '{"protein":12}' });
  });

  it('marks a model call that failed, and leaves embeddings and calls between cases out', async () => {
    const up = await upstream((req, _body, res) => {
      if (req.url?.includes('embeddings')) return json(res, { object: 'list', data: [{ embedding: [0.1] }] });
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'model not loaded' } }));
    });
    const { rec, url } = await recorder(up.url);
    await post(`${url}/v1/chat/completions`, { messages: [{ role: 'user', content: 'before' }] });
    expect(rec.stray).toBe(1);
    rec.begin();
    await post(`${url}/v1/embeddings`, { model: 'e', input: 'đau lưng' });
    const failed = await post(`${url}/v1/chat/completions`, { messages: [{ role: 'user', content: 'x' }] });
    expect(failed.status).toBe(500);
    const steps = rec.end();
    expect(steps).toEqual([expect.objectContaining({ name: 'model', output: 'error: HTTP 500: model not loaded' })]);
  });

  it('answers 502 and records the error when the model server is down', async () => {
    const { rec, url } = await recorder('http://127.0.0.1:9');
    rec.begin();
    const res = await post(`${url}/v1/chat/completions`, { messages: [{ role: 'user', content: 'x' }] });
    expect(res.status).toBe(502);
    expect(rec.end()[0]?.output).toMatch(/^error: cannot reach 127\.0\.0\.1:9/);
  });

  it('reads the OpenAI Responses format and its tool results', () => {
    const r = parseCompletion(JSON.stringify({ object: 'response', model: 'gpt-y', output: [{ type: 'function_call', call_id: 'k1', name: 'search', arguments: '{"q":"a"}' }] }), 'application/json');
    expect(r).toMatchObject({ model: 'gpt-y', toolCalls: [{ id: 'k1', name: 'search', input: '{"q":"a"}' }] });
    expect(toolResultsOf({ input: [{ type: 'function_call', call_id: 'k1' }, { type: 'function_call_output', call_id: 'k1', output: 'ok' }] })).toEqual([{ id: 'k1', output: 'ok' }]);
    // Only results after the model's last turn are new; older ones are history.
    expect(toolResultsOf({ messages: [{ role: 'tool', tool_call_id: 'old', content: 'a' }, { role: 'assistant', content: 'x' }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'b' }] }] }] }))
      .toEqual([{ id: 't2', output: 'b' }]);
  });
});

describe('record: the target while recording', () => {
  it('runs cases one at a time and adds the recorded steps after the steps the app reported', async () => {
    const up = await upstream((_req, _body, res) => json(res, { choices: [{ message: { content: 'ok', tool_calls: [{ id: 'z', function: { name: 'lookup', arguments: '{}' } }] } }] }));
    const { rec, url } = await recorder(up.url);
    let running = 0;
    let most = 0;
    const app: Provider = {
      name: 'command',
      async complete(req) {
        running++;
        most = Math.max(most, running);
        await post(`${url}/v1/chat/completions`, { messages: req.messages });
        running--;
        return { text: 'done', ...(req.caseId === 'a' ? { trace: [{ name: 'router', type: 'agent' }] } : {}) };
      },
    };
    const target = recordingProvider(app, rec);
    const [a, b] = await Promise.all([
      target.complete({ messages: [{ role: 'user', content: '1' }], caseId: 'a' }),
      target.complete({ messages: [{ role: 'user', content: '2' }], caseId: 'b' }),
    ]);
    expect(most).toBe(1);
    expect(a?.trace?.map((s) => s.name)).toEqual(['router', 'model', 'lookup']);
    expect(b?.trace?.map((s) => s.name)).toEqual(['model', 'lookup']);
    expect(rec.cases).toBe(2);
    expect(rec.casesWithCalls).toBe(2);
  });

  it('checks the record settings', () => {
    const base = { target: { provider: 'command', command: ['node', 'app.js'], record: { upstream: 'http://localhost:11434/' } } };
    expect(parseConfig(base, '/x/casemap.yaml').target.record).toEqual({ upstream: 'http://localhost:11434', port: 8790, host: '127.0.0.1', settleMs: 0 });
    expect(() => parseConfig({ target: { provider: 'openai', model: 'm', record: { upstream: 'http://a' } } }, '/x/casemap.yaml')).toThrow(/works with provider "command"/);
    expect(() => parseConfig({ target: { ...base.target, record: { upstream: 'localhost:11434' } } }, '/x/casemap.yaml')).toThrow(/"upstream" must be/);
    expect(() => parseConfig({ target: { ...base.target, record: { upstream: 'http://a', port: 70000 } } }, '/x/casemap.yaml')).toThrow(/"port"/);
    expect(() => parseConfig({ ...base, judge: { provider: 'command', command: ['x'], record: { upstream: 'http://a' } } }, '/x/casemap.yaml')).toThrow(/only for "target"/);
  });
});
