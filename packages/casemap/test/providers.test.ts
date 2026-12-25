import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from '../src/config.js';
import { anthropicProvider, type AnthropicLike } from '../src/providers/anthropic.js';
import { commandProvider } from '../src/providers/command.js';
import { openaiProvider } from '../src/providers/openai.js';
import { tempDir } from './helpers.js';

describe('anthropic provider', () => {
  function fake(response: object): { client: AnthropicLike; calls: unknown[] } {
    const calls: unknown[] = [];
    const client = { beta: { messages: { create: (p: unknown) => { calls.push(p); return Promise.resolve(response); } } } } as unknown as AnthropicLike;
    return { client, calls };
  }

  it('sends system, messages, the default model and server-side fallback', async () => {
    const { client, calls } = fake({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Gọi 115' }], usage: {} });
    const p = anthropicProvider({ provider: 'anthropic', effort: 'low' }, client);
    const reply = await p.complete({ system: 'S', messages: [{ role: 'user', content: 'đau ngực' }] });
    expect(reply).toEqual({ text: 'Gọi 115', servedBy: 'claude-opus-5-5' });
    expect(calls[0]).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      system: 'S',
      messages: [{ role: 'user', content: 'đau ngực' }],
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
  });

  it('marks fallback answers and refusals, and can turn fallback off', async () => {
    const { client } = fake({ model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'x' }], usage: { iterations: [{ type: 'message' }, { type: 'fallback_message' }] } });
    expect(await anthropicProvider({ provider: 'anthropic' }, client).complete({ messages: [{ role: 'user', content: 'q' }] })).toEqual({ text: 'x', servedBy: 'claude-opus-4-8', fallback: true });
    const refused = fake({ model: 'm', stop_reason: 'refusal', content: [], usage: {} });
    expect(await anthropicProvider({ provider: 'anthropic', fallbacks: false, model: 'm' }, refused.client).complete({ messages: [{ role: 'user', content: 'q' }] })).toEqual({ text: '', servedBy: 'm', refusal: true });
    expect(refused.calls[0]).not.toHaveProperty('fallbacks');
    expect(refused.calls[0]).not.toHaveProperty('betas');
  });
});

describe('openai-compatible provider', () => {
  it('posts chat completions with the key from the named environment variable', async () => {
    const calls: { url: string; init: { headers: Record<string, string>; body: string } }[] = [];
    const fetchImpl = (url: string, init: { headers: Record<string, string>; body: string }) => {
      calls.push({ url, init });
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ model: 'qwen', choices: [{ message: { content: 'Nghỉ ngơi' } }] })) });
    };
    const p = openaiProvider({ provider: 'openai', model: 'qwen', baseUrl: 'http://localhost:11434/v1/', apiKeyEnv: 'MY_KEY' }, fetchImpl, { MY_KEY: 'k' });
    const reply = await p.complete({ system: 'S', messages: [{ role: 'user', content: 'đau chân' }] });
    expect(reply).toEqual({ text: 'Nghỉ ngơi', servedBy: 'qwen' });
    expect(calls[0]?.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(calls[0]?.init.headers['authorization']).toBe('Bearer k');
    expect(JSON.parse(calls[0]?.init.body ?? '')).toEqual({ model: 'qwen', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'đau chân' }] });
  });

  it('sends no key to a local server unless asked, and reports HTTP errors', async () => {
    const fetchImpl = (_url: string, init: { headers: Record<string, string> }) =>
      Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve(`boom ${init.headers['authorization'] ?? 'nokey'}`) });
    const p = openaiProvider({ provider: 'openai', model: 'm', baseUrl: 'http://localhost:8000/v1' }, fetchImpl, {});
    await expect(p.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow('HTTP 500: boom nokey');
    const cloud = openaiProvider({ provider: 'openai', model: 'm' }, fetchImpl, {});
    await expect(cloud.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow('OPENAI_API_KEY is not set');
  });
});

describe('command provider', () => {
  const dir = tempDir({
    'echo.mjs': `let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => {
  const req = JSON.parse(s);
  const last = req.messages[req.messages.length - 1].content;
  if (last === 'json') process.stdout.write(JSON.stringify({ text: 'from json', model: 'my-agent' }));
  else if (last === 'fail') { process.stderr.write('agent crashed'); process.exit(3); }
  else process.stdout.write('[' + req.system + '] ' + last + '\\n');
});`,
  });

  it('passes system and messages on stdin and reads the reply from stdout', async () => {
    const p = commandProvider({ provider: 'command', command: [process.execPath, 'echo.mjs'] }, dir);
    expect(await p.complete({ system: 'S', messages: [{ role: 'user', content: 'đau ngực' }] })).toEqual({ text: '[S] đau ngực' });
    expect(await p.complete({ messages: [{ role: 'user', content: 'json' }] })).toEqual({ text: 'from json', servedBy: 'my-agent' });
  });

  it('turns a non-zero exit into an error with the end of stderr', async () => {
    const p = commandProvider({ provider: 'command', command: [process.execPath, join(dir, 'echo.mjs')] }, dir);
    await expect(p.complete({ messages: [{ role: 'user', content: 'fail' }] })).rejects.toThrow('exit code 3: agent crashed');
  });
});

describe('config', () => {
  it('fills defaults and resolves paths from the config folder', () => {
    const c = parseConfig({ target: { provider: 'anthropic' } }, '/p/casemap.yaml');
    expect(c).toMatchObject({ repeats: 1, passThreshold: 1, concurrency: 4, minCases: 3 });
    expect(c.cases.replace(/\\/g, '/')).toMatch(/\/p\/cases$/);
    expect(c.runs.replace(/\\/g, '/')).toMatch(/\/p\/\.casemap\/runs$/);
  });

  it('rejects typos and missing fields with a clear message', () => {
    expect(() => parseConfig({ target: { provider: 'anthropic' }, repeat: 3 }, 'c')).toThrow('unknown key "repeat"');
    expect(() => parseConfig({ target: { provider: 'gpt' } }, 'c')).toThrow('"provider" must be one of');
    expect(() => parseConfig({ target: { provider: 'command' } }, 'c')).toThrow('needs "command"');
    expect(() => parseConfig({ target: { provider: 'openai' } }, 'c')).toThrow('needs "model"');
    expect(() => parseConfig({ target: { provider: 'anthropic', apiKey: 'x' } }, 'c')).toThrow(ConfigError);
    expect(() => parseConfig({ target: { provider: 'anthropic' }, repeats: 0 }, 'c')).toThrow('"repeats" must be a number from 1 to 50');
  });
});
