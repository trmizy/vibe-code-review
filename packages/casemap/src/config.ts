import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { load } from 'js-yaml';

export type ProviderName = 'anthropic' | 'openai' | 'command' | 'replay';

/** How to reach the system under test (or the judge). */
export interface ProviderConfig {
  provider: ProviderName;
  model?: string;
  /** System prompt file, relative to the config file. */
  system?: string;
  /** System prompt text, when there is no file. */
  systemText?: string;
  /** openai: base URL of an OpenAI-compatible server (OpenAI, Ollama, vLLM, LM Studio...). */
  baseUrl?: string;
  /** openai: name of the environment variable holding the key. Keys never go in this file. */
  apiKeyEnv?: string;
  /** command: program and arguments. Gets JSON {system, messages} on stdin, prints the reply. */
  command?: string[];
  timeoutSeconds?: number;
  /** replay: YAML/JSON file of recorded replies, keyed by case id or by the user's text. */
  file?: string;
  maxTokens?: number;
  /** anthropic: output_config.effort. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** anthropic: server-side fallback on refusal (default true; the answer is then marked as a fallback). */
  fallbacks?: boolean;
  /**
   * Files or folders of the harness (relative to the config file). Their content is hashed into
   * each run, so `diff` can say the harness changed even when casemap cannot see the prompt
   * (for example with the command provider).
   */
  fingerprint?: string[];
  /**
   * target with provider "command" only: casemap listens on host:port and passes the app's model
   * calls on to "upstream", recording each model call and tool call as a trace step.
   */
  record?: RecordConfig;
}

export interface RecordConfig {
  /** Where the model really is, e.g. http://localhost:11434 or https://api.openai.com. */
  upstream: string;
  port: number;
  host: string;
  /** Milliseconds to keep listening after the app replied (for model calls it makes after replying). */
  settleMs: number;
}

export interface Config {
  /** Folder of the config file; relative paths start here. */
  dir: string;
  file: string;
  cases: string;
  runs: string;
  /** How many times each case runs (models do not answer the same way every time). */
  repeats: number;
  /** Share of attempts that must pass for the case to pass (1 = all). */
  passThreshold: number;
  concurrency: number;
  /** Leaves with fewer cases are reported as thin. */
  minCases: number;
  target: ProviderConfig;
  judge?: ProviderConfig;
  /** Model that proposes new cases for `casemap expand` (falls back to the judge). */
  expander?: ProviderConfig;
  /** Folder for `casemap expand` proposals. */
  proposals: string;
}

const PROVIDERS: ProviderName[] = ['anthropic', 'openai', 'command', 'replay'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const TOP_KEYS = new Set(['cases', 'runs', 'repeats', 'passThreshold', 'concurrency', 'minCases', 'target', 'judge', 'expander', 'proposals']);
const PROVIDER_KEYS = new Set(['provider', 'model', 'system', 'systemText', 'baseUrl', 'apiKeyEnv', 'command', 'timeoutSeconds', 'file', 'maxTokens', 'effort', 'fallbacks', 'fingerprint', 'record']);

/** A mistake in what the user asked for or wrote (not a bug in casemap). */
export class UserError extends Error {}
export class ConfigError extends UserError {}

export function loadConfig(file: string): Config {
  const path = resolve(file);
  let raw: unknown;
  try {
    raw = load(readFileSync(path, 'utf8'), { filename: path });
  } catch (e) {
    throw new ConfigError(`Cannot read ${path}: ${(e as Error).message.split('\n')[0]}`);
  }
  return parseConfig(raw, path);
}

export function parseConfig(raw: unknown, path: string): Config {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ConfigError(`${path}: expected a mapping`);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!TOP_KEYS.has(k)) throw new ConfigError(`${path}: unknown key "${k}"`);
  const dir = dirname(path);
  const num = (k: string, def: number, min: number, max: number): number => {
    const v = r[k];
    if (v === undefined) return def;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new ConfigError(`${path}: "${k}" must be a number from ${min} to ${max}`);
    return v;
  };
  const config: Config = {
    dir,
    file: path,
    cases: resolve(dir, typeof r['cases'] === 'string' ? r['cases'] : 'cases'),
    runs: resolve(dir, typeof r['runs'] === 'string' ? r['runs'] : '.casemap/runs'),
    proposals: resolve(dir, typeof r['proposals'] === 'string' ? r['proposals'] : 'proposals'),
    repeats: Math.round(num('repeats', 1, 1, 50)),
    passThreshold: num('passThreshold', 1, 0.01, 1),
    concurrency: Math.round(num('concurrency', 4, 1, 64)),
    minCases: Math.round(num('minCases', 3, 1, 1000)),
    target: parseProvider(r['target'], `${path}: target`),
  };
  if (config.target.record && config.target.provider !== 'command') {
    throw new ConfigError(`${path}: target: "record" works with provider "command" (your app calls the model, casemap listens in between)`);
  }
  if (r['judge'] !== undefined) config.judge = parseProvider(r['judge'], `${path}: judge`);
  if (r['expander'] !== undefined) config.expander = parseProvider(r['expander'], `${path}: expander`);
  for (const k of ['judge', 'expander'] as const) {
    if (config[k]?.record) throw new ConfigError(`${path}: ${k}: "record" is only for "target"`);
  }
  return config;
}

function parseProvider(raw: unknown, where: string): ProviderConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ConfigError(`${where} must be a mapping with "provider"`);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!PROVIDER_KEYS.has(k)) throw new ConfigError(`${where}: unknown key "${k}"`);
  const provider = r['provider'];
  if (typeof provider !== 'string' || !PROVIDERS.includes(provider as ProviderName)) {
    throw new ConfigError(`${where}: "provider" must be one of ${PROVIDERS.join(', ')}`);
  }
  const out: ProviderConfig = { provider: provider as ProviderName };
  for (const k of ['model', 'system', 'systemText', 'baseUrl', 'apiKeyEnv', 'file'] as const) {
    const v = r[k];
    if (v === undefined) continue;
    if (typeof v !== 'string') throw new ConfigError(`${where}: "${k}" must be text`);
    out[k] = v;
  }
  if (r['command'] !== undefined) {
    const c = r['command'];
    if (!Array.isArray(c) || c.length === 0 || c.some((x) => typeof x !== 'string')) throw new ConfigError(`${where}: "command" must be a list such as ["python", "agent.py"]`);
    out.command = c as string[];
  }
  if (r['fingerprint'] !== undefined) {
    const f = r['fingerprint'];
    if (!Array.isArray(f) || f.length === 0 || f.some((x) => typeof x !== 'string' || !x)) throw new ConfigError(`${where}: "fingerprint" must be a list of files or folders`);
    out.fingerprint = f as string[];
  }
  for (const k of ['timeoutSeconds', 'maxTokens'] as const) {
    const v = r[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || v <= 0) throw new ConfigError(`${where}: "${k}" must be a positive number`);
    out[k] = v;
  }
  if (r['effort'] !== undefined) {
    if (typeof r['effort'] !== 'string' || !EFFORTS.includes(r['effort'])) throw new ConfigError(`${where}: "effort" must be one of ${EFFORTS.join(', ')}`);
    out.effort = r['effort'] as ProviderConfig['effort'] & string;
  }
  if (r['fallbacks'] !== undefined) {
    if (typeof r['fallbacks'] !== 'boolean') throw new ConfigError(`${where}: "fallbacks" must be true or false`);
    out.fallbacks = r['fallbacks'];
  }
  if (r['record'] !== undefined) out.record = parseRecord(r['record'], `${where}: record`);
  if (out.provider === 'command' && !out.command) throw new ConfigError(`${where}: provider "command" needs "command"`);
  if (out.provider === 'replay' && !out.file) throw new ConfigError(`${where}: provider "replay" needs "file"`);
  if (out.provider === 'openai' && !out.model) throw new ConfigError(`${where}: provider "openai" needs "model"`);
  return out;
}

function parseRecord(raw: unknown, where: string): RecordConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ConfigError(`${where} must be a mapping with "upstream" (where the model really is)`);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!['upstream', 'port', 'host', 'settleMs'].includes(k)) throw new ConfigError(`${where}: unknown key "${k}"`);
  const upstream = r['upstream'];
  let url: URL | undefined;
  try {
    url = typeof upstream === 'string' ? new URL(upstream) : undefined;
  } catch {
    url = undefined;
  }
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new ConfigError(`${where}: "upstream" must be the model server's address, such as http://localhost:11434 or https://api.openai.com`);
  }
  const port = r['port'] ?? 8790;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${where}: "port" must be a whole number from 1 to 65535`);
  const host = r['host'] ?? '127.0.0.1';
  if (typeof host !== 'string' || !host) throw new ConfigError(`${where}: "host" must be text, such as 127.0.0.1`);
  const settleMs = r['settleMs'] ?? 0;
  if (typeof settleMs !== 'number' || !Number.isInteger(settleMs) || settleMs < 0 || settleMs > 60000) throw new ConfigError(`${where}: "settleMs" must be a whole number of milliseconds from 0 to 60000`);
  return { upstream: url.toString().replace(/\/+$/, ''), port, host, settleMs };
}

/** The system prompt text: from the file if set, else the inline text. */
export function readSystem(config: Config, p: ProviderConfig): string | undefined {
  if (p.system) {
    const path = resolve(config.dir, p.system);
    try {
      return readFileSync(path, 'utf8');
    } catch {
      throw new ConfigError(`Cannot read system prompt ${path}`);
    }
  }
  return p.systemText;
}
