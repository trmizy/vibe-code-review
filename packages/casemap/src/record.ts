import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RecordConfig } from './config.js';
import { parseTrace } from './criteria.js';
import type { CompletionRequest, Provider, Reply } from './providers/types.js';
import type { TraceStep } from './types.js';

/**
 * Records the trace of an app that does not report its own steps.
 *
 * casemap listens on a local port and passes every request on to the real model server
 * ("upstream"). The app is pointed at casemap instead of the model, the same way it is pointed at
 * the model (only the host and port change). Each model call becomes a step named "model", and
 * each tool the model asks for becomes a step with the tool's name and arguments; the tool's result
 * is filled in when the app sends it back to the model.
 *
 * Understands the OpenAI chat-completions and Responses formats (OpenAI, Ollama /v1, vLLM,
 * LM Studio...), Anthropic Messages, and Ollama's /api/chat, streamed or not. Headers, keys
 * included, are passed on and never recorded.
 */


const MAX_BODY = 32 * 1024 * 1024;
const MAX_CAPTURE = 16 * 1024 * 1024;
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding', 'expect']);
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding']);

export interface ToolCall { id?: string; name: string; input: string }
export interface ToolResult { id?: string; name?: string; output: string }

/** One model call seen by the recorder. */
export interface Exchange {
  /** When the app sent the request (milliseconds since 1970). */
  at: number;
  path: string;
  status: number;
  ms: number;
  model?: string;
  text: string;
  toolCalls: ToolCall[];
  /** Results of earlier tool calls that the app sent with this request. */
  toolResults: ToolResult[];
  error?: string;
}

/** What arrived during one case: model calls, and steps the app posted to /__casemap/steps. */
interface Window { exchanges: Exchange[]; posted: Record<string, unknown>[] }

/** Path where an app can post the steps casemap cannot see (tools it runs itself). Never passed on. */
export const STEPS_PATH = '/__casemap/steps';

export class Recorder {
  private server: Server | undefined;
  private window: Window | undefined;
  private readonly base: string;
  /** Model calls that ended while no case was running; their steps are not in any trace. */
  stray = 0;
  /** Cases run while recording, and how many of them made at least one model call. */
  cases = 0;
  casesWithCalls = 0;
  onExchange: ((x: Exchange) => void) | undefined;
  onSteps: ((steps: Record<string, unknown>[]) => void) | undefined;

  constructor(readonly config: RecordConfig, private readonly timeoutMs = 600_000) {
    this.base = config.upstream.replace(/\/+$/, '');
  }

  /** Starts listening; returns the address to point the app at. */
  start(): Promise<string> {
    return new Promise((resolvePromise, reject) => {
      const server = createServer((req, res) => {
        this.handle(req, res).catch((e: unknown) => {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `casemap record: ${(e as Error).message}` } }));
        });
      });
      server.once('error', (e: NodeJS.ErrnoException) => {
        reject(new Error(e.code === 'EADDRINUSE'
          ? `Port ${this.config.port} is in use. Pick another "record.port" (and point your app at it).`
          : `Cannot listen on ${this.config.host}:${this.config.port}: ${e.message}`));
      });
      server.listen(this.config.port, this.config.host, () => {
        this.server = server;
        resolvePromise(this.url());
      });
    });
  }

  url(): string {
    const addr = this.server?.address() as AddressInfo | null | undefined;
    const port = addr?.port ?? this.config.port;
    const host = this.config.host.includes(':') ? `[${this.config.host}]` : this.config.host;
    return `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
  }

  stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return Promise.resolve();
    server.closeAllConnections();
    return new Promise((r) => server.close(() => r()));
  }

  /** Starts collecting the model calls of one case. */
  begin(): void {
    this.window = { exchanges: [], posted: [] };
  }

  /** Stops collecting and returns the steps of the model calls since begin(). */
  end(): TraceStep[] {
    const w = this.window;
    this.window = undefined;
    if (!w) return [];
    this.cases++;
    if (w.exchanges.length || w.posted.length) this.casesWithCalls++;
    return stepsOf(w.exchanges, w.posted);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const window = this.window;
    const path = req.url ?? '/';
    const body = await readBody(req);
    if (body === undefined) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'casemap record: request body is too large' } }));
      return;
    }
    const json = parseJson(body.toString('utf8'));
    if (path.split('?')[0] === STEPS_PATH) {
      const ok = req.method === 'POST' && json !== undefined;
      const list = Array.isArray(json) ? json : isObj(json) && Array.isArray(json['steps']) ? json['steps'] : [json];
      const steps = ok ? list.filter(isObj).map((s) => ('at' in s || 'startedAt' in s || 'time' in s || 'ts' in s ? s : { ...s, at: started })) : [];
      if (steps.length) {
        this.onSteps?.(steps);
        if (window && this.window === window) window.posted.push(...steps);
        else this.stray += steps.length;
      }
      res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { recorded: steps.length } : { error: 'POST a step {"name": ...} or a list of steps as JSON' }));
      return;
    }
    const isChat = isChatRequest(json, path);
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || DROP_REQUEST.has(k.toLowerCase())) continue;
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    const method = req.method ?? 'GET';
    const keep = (x: Exchange): void => {
      if (!isChat && x.text === '' && x.toolCalls.length === 0) return;
      this.onExchange?.(x);
      if (window && this.window === window) window.exchanges.push(x);
      else this.stray++;
    };
    const exchange = (status: number, parsed: Parsed | undefined, error?: string): Exchange => {
      const x: Exchange = {
        at: started, path, status, ms: Date.now() - started,
        text: parsed?.text ?? '', toolCalls: parsed?.toolCalls ?? [], toolResults: isChat ? toolResultsOf(json) : [],
      };
      const model = parsed?.model ?? modelOf(json);
      if (model) x.model = model;
      const err = error ?? parsed?.error;
      if (err) x.error = err;
      return x;
    };
    let upstream: Response;
    try {
      upstream = await fetch(this.base + path, {
        method, headers, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs),
        ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
      });
    } catch (e) {
      const message = `cannot reach ${new URL(this.base).host}: ${(e as Error).message}`;
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `casemap record: ${message}` } }));
      if (isChat) keep(exchange(502, undefined, message));
      return;
    }
    const out: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      if (!DROP_RESPONSE.has(k.toLowerCase())) out[k] = v;
    });
    res.writeHead(upstream.status, out);
    const chunks: Buffer[] = [];
    let captured = 0;
    if (upstream.body) {
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
        if (captured < MAX_CAPTURE) {
          chunks.push(Buffer.from(value));
          captured += value.byteLength;
        }
      }
    }
    res.end();
    if (method !== 'POST') return;
    const text = Buffer.concat(chunks).toString('utf8');
    const parsed = parseCompletion(text, upstream.headers.get('content-type') ?? '');
    if (!upstream.ok) {
      if (isChat) keep(exchange(upstream.status, undefined, `HTTP ${upstream.status}: ${errorText(text)}`));
      return;
    }
    if (parsed || isChat) keep(exchange(upstream.status, parsed));
  }
}

/**
 * Runs the target one case at a time while the recorder listens, and adds the recorded steps to
 * each reply (after any steps the app reported itself).
 */
export function recordingProvider(inner: Provider, recorder: Recorder): Provider {
  let queue: Promise<unknown> = Promise.resolve();
  const once = async (req: CompletionRequest): Promise<Reply> => {
    recorder.begin();
    let reply: Reply;
    try {
      reply = await inner.complete(req);
    } catch (e) {
      recorder.end();
      throw e;
    }
    if (recorder.config.settleMs > 0) await new Promise((r) => setTimeout(r, recorder.config.settleMs));
    const steps = recorder.end();
    const reported = reply.trace ?? [];
    // With start times on every step the app reported, the two lists merge in time order;
    // without them the app's steps come first. An empty trace means "nothing ran", which is a finding.
    const timed = reported.length > 0 && reported.every((s) => s.at !== undefined);
    return { ...reply, trace: timed ? byTime([...reported, ...steps]) : [...reported, ...steps] };
  };
  return {
    ...inner,
    complete(req: CompletionRequest): Promise<Reply> {
      const next = queue.then(() => once(req));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

/** Stable sort by start time; steps without one keep their place after the previous timed step. */
export function byTime(steps: TraceStep[]): TraceStep[] {
  let last = -Infinity;
  const keyed = steps.map((s, i) => {
    if (s.at !== undefined) last = s.at;
    return { s, i, t: s.at ?? last };
  });
  return keyed.sort((a, b) => a.t - b.t || a.i - b.i).map((k) => k.s);
}

/**
 * Turns model calls into trace steps: "model" for each call, then one step per tool it asked for;
 * then mixes in the steps the app posted, in time order.
 */
export function stepsOf(exchanges: Exchange[], posted: Record<string, unknown>[] = []): TraceStep[] {
  const raw: { name: string; type: string; input?: string; output?: string; ms?: number; id?: string; at?: number }[] = [];
  for (const x of exchanges) {
    for (const r of x.toolResults) {
      const pending = raw.filter((s) => s.type === 'tool' && s.output === undefined);
      const match = (r.id && pending.find((s) => s.id === r.id))
        ?? (r.name && pending.find((s) => s.name === r.name))
        ?? (!r.id && !r.name ? pending[0] : undefined);
      if (match) match.output = r.output;
    }
    raw.push({ name: 'model', type: 'model', ms: x.ms, at: x.at, ...(x.error ? { output: `error: ${x.error}` } : x.text ? { output: x.text } : {}) });
    // A tool the model asked for runs after the model's reply arrived.
    for (const c of x.toolCalls) raw.push({ name: c.name, type: 'tool', input: c.input, at: x.at + x.ms, ...(c.id ? { id: c.id } : {}) });
  }
  // parseTrace keeps only the step fields (the call id stays out) and caps their length.
  return byTime([...(parseTrace(raw) ?? []), ...(parseTrace(posted) ?? [])]);
}

export interface Parsed {
  model?: string;
  text: string;
  toolCalls: ToolCall[];
  error?: string;
}

/** Reads a model reply in any of the understood formats, streamed or whole. */
export function parseCompletion(text: string, contentType: string): Parsed | undefined {
  const t = text.trim();
  if (!t) return undefined;
  const acc = new Accumulator();
  if (/event-stream/i.test(contentType) || /^(data|event):/m.test(t.slice(0, 200))) {
    for (const line of t.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      const v = parseJson(data);
      if (v !== undefined) acc.add(v);
    }
  } else {
    const whole = parseJson(t);
    if (whole !== undefined) acc.add(whole);
    else for (const line of t.split(/\r?\n/)) {
      const v = parseJson(line.trim());
      if (v !== undefined) acc.add(v);
    }
  }
  return acc.result();
}

class Accumulator {
  private seen = false;
  private model: string | undefined;
  private error: string | undefined;
  private text = '';
  private calls: { id?: string; name: string; input: string }[] = [];
  /** Streamed OpenAI tool calls by index, Anthropic blocks by index. */
  private byIndex = new Map<number, { id?: string; name: string; input: string }>();

  add(v: unknown): void {
    if (!isObj(v)) return;
    if (typeof v['model'] === 'string') this.model = v['model'];
    if (isObj(v['error'])) this.error = String(v['error']['message'] ?? JSON.stringify(v['error']));
    // OpenAI chat completions, whole or streamed.
    if (Array.isArray(v['choices'])) {
      this.seen = true;
      const choice = v['choices'][0];
      if (!isObj(choice)) return;
      const m = isObj(choice['message']) ? choice['message'] : isObj(choice['delta']) ? choice['delta'] : undefined;
      if (!m) return;
      if (typeof m['content'] === 'string') this.text += m['content'];
      if (Array.isArray(m['tool_calls'])) {
        for (const [i, tc] of m['tool_calls'].entries()) {
          if (!isObj(tc)) continue;
          const fn = isObj(tc['function']) ? tc['function'] : {};
          const index = typeof tc['index'] === 'number' ? tc['index'] : i;
          const known = isObj(choice['delta']) ? this.byIndex.get(index) : undefined;
          const call = known ?? { name: '', input: '' };
          if (typeof tc['id'] === 'string') call.id = tc['id'];
          if (typeof fn['name'] === 'string') call.name += fn['name'];
          if (typeof fn['arguments'] === 'string') call.input += fn['arguments'];
          else if (fn['arguments'] !== undefined) call.input = JSON.stringify(fn['arguments']);
          if (!known) {
            this.calls.push(call);
            if (isObj(choice['delta'])) this.byIndex.set(index, call);
          }
        }
      }
      return;
    }
    // Anthropic Messages, whole.
    if (v['type'] === 'message' && Array.isArray(v['content'])) {
      this.seen = true;
      for (const b of v['content']) this.block(b);
      return;
    }
    // Anthropic Messages, streamed.
    if (v['type'] === 'message_start' && isObj(v['message'])) {
      this.seen = true;
      if (typeof v['message']['model'] === 'string') this.model = v['message']['model'];
      return;
    }
    if (v['type'] === 'content_block_start' && isObj(v['content_block'])) {
      this.seen = true;
      const b = v['content_block'];
      if (b['type'] === 'tool_use') {
        const call = { name: String(b['name'] ?? ''), input: '', ...(typeof b['id'] === 'string' ? { id: b['id'] } : {}) };
        this.calls.push(call);
        if (typeof v['index'] === 'number') this.byIndex.set(v['index'], call);
      } else if (b['type'] === 'text' && typeof b['text'] === 'string') this.text += b['text'];
      return;
    }
    if (v['type'] === 'content_block_delta' && isObj(v['delta'])) {
      const d = v['delta'];
      if (d['type'] === 'text_delta' && typeof d['text'] === 'string') this.text += d['text'];
      if (d['type'] === 'input_json_delta' && typeof d['partial_json'] === 'string' && typeof v['index'] === 'number') {
        const call = this.byIndex.get(v['index']);
        if (call) call.input += d['partial_json'];
      }
      return;
    }
    // OpenAI Responses, whole or the final streamed event.
    const response = v['type'] === 'response.completed' && isObj(v['response']) ? v['response'] : v['object'] === 'response' ? v : undefined;
    if (response) {
      this.seen = true;
      if (typeof response['model'] === 'string') this.model = response['model'];
      for (const item of Array.isArray(response['output']) ? response['output'] : []) {
        if (!isObj(item)) continue;
        if (item['type'] === 'function_call') {
          this.calls.push({ name: String(item['name'] ?? ''), input: typeof item['arguments'] === 'string' ? item['arguments'] : JSON.stringify(item['arguments'] ?? {}), ...(typeof item['call_id'] === 'string' ? { id: item['call_id'] } : {}) });
        } else if (item['type'] === 'message' && Array.isArray(item['content'])) {
          for (const c of item['content']) if (isObj(c) && typeof c['text'] === 'string') this.text += c['text'];
        }
      }
      return;
    }
    // Ollama /api/chat, whole or one streamed line.
    if (isObj(v['message']) && ('done' in v || typeof v['message']['role'] === 'string')) {
      this.seen = true;
      const m = v['message'];
      if (typeof m['content'] === 'string') this.text += m['content'];
      for (const tc of Array.isArray(m['tool_calls']) ? m['tool_calls'] : []) {
        if (!isObj(tc) || !isObj(tc['function'])) continue;
        const fn = tc['function'];
        const args = fn['arguments'];
        this.calls.push({ name: String(fn['name'] ?? ''), input: typeof args === 'string' ? args : JSON.stringify(args ?? {}), ...(typeof tc['id'] === 'string' ? { id: tc['id'] } : {}) });
      }
    }
  }

  private block(b: unknown): void {
    if (!isObj(b)) return;
    if (b['type'] === 'text' && typeof b['text'] === 'string') this.text += b['text'];
    if (b['type'] === 'tool_use') this.calls.push({ name: String(b['name'] ?? ''), input: JSON.stringify(b['input'] ?? {}), ...(typeof b['id'] === 'string' ? { id: b['id'] } : {}) });
  }

  result(): Parsed | undefined {
    if (!this.seen && !this.error) return undefined;
    const out: Parsed = { text: this.text, toolCalls: this.calls.filter((c) => c.name) };
    if (this.model) out.model = this.model;
    if (this.error) out.error = this.error;
    return out;
  }
}

/** A chat request: "messages" (chat completions, Anthropic, Ollama), or "input" sent to /responses (not embeddings). */
function isChatRequest(json: unknown, path: string): boolean {
  if (!isObj(json)) return false;
  if (Array.isArray(json['messages'])) return true;
  return /\/responses(\?|$)/.test(path) && (Array.isArray(json['input']) || typeof json['input'] === 'string');
}

function modelOf(json: unknown): string | undefined {
  return isObj(json) && typeof json['model'] === 'string' ? json['model'] : undefined;
}

/** Tool results the app sends back: those after the model's last turn in the conversation. */
export function toolResultsOf(json: unknown): ToolResult[] {
  if (!isObj(json)) return [];
  const items = Array.isArray(json['messages']) ? json['messages'] : Array.isArray(json['input']) ? json['input'] : [];
  let last = -1;
  items.forEach((m, i) => {
    if (isObj(m) && (m['role'] === 'assistant' || m['type'] === 'function_call')) last = i;
  });
  const out: ToolResult[] = [];
  for (const m of items.slice(last + 1)) {
    if (!isObj(m)) continue;
    if (m['role'] === 'tool') {
      const name = typeof m['tool_name'] === 'string' ? m['tool_name'] : typeof m['name'] === 'string' ? m['name'] : undefined;
      out.push({ output: asText(m['content']), ...(typeof m['tool_call_id'] === 'string' ? { id: m['tool_call_id'] } : {}), ...(name ? { name } : {}) });
    } else if (m['type'] === 'function_call_output') {
      out.push({ output: asText(m['output']), ...(typeof m['call_id'] === 'string' ? { id: m['call_id'] } : {}) });
    } else if (m['role'] === 'user' && Array.isArray(m['content'])) {
      for (const b of m['content']) {
        if (isObj(b) && b['type'] === 'tool_result') out.push({ output: asText(b['content']), ...(typeof b['tool_use_id'] === 'string' ? { id: b['tool_use_id'] } : {}) });
      }
    }
  }
  return out;
}

function asText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((p) => isObj(p) && typeof p['text'] === 'string')) return v.map((p) => (p as { text: string }).text).join('');
  return v === undefined || v === null ? '' : JSON.stringify(v);
}

function errorText(text: string): string {
  const v = parseJson(text);
  if (isObj(v) && isObj(v['error']) && typeof v['error']['message'] === 'string') return v['error']['message'].slice(0, 200);
  return text.trim().slice(0, 200);
}

function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) tooBig = true;
      else chunks.push(c);
    });
    req.on('end', () => resolvePromise(tooBig ? undefined : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(s: string): unknown {
  if (!s || (s[0] !== '{' && s[0] !== '[')) return undefined;
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One line per model call, for `casemap record`. */
export function formatExchange(x: Exchange): string {
  const head = `${x.model ?? 'model'} ${x.ms}ms`;
  if (x.error) return `${head}  error: ${x.error}`;
  const calls = x.toolCalls.map((c) => `${c.name}(${c.input.length > 80 ? `${c.input.slice(0, 80)}…` : c.input})`);
  const said = x.text ? `"${x.text.replace(/\s+/g, ' ').slice(0, 80)}${x.text.length > 80 ? '…' : ''}"` : '';
  const back = x.toolResults.length ? `${x.toolResults.length} tool result(s) in, ` : '';
  return `${head}  ${back}${calls.length ? `asks for ${calls.join(', ')}` : said || '(empty reply)'}`;
}
