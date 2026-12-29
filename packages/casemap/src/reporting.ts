import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import pkg from '../package.json';

/**
 * Opt-in reports about casemap itself (crashes, and feedback the user types) to a collector.
 * Crash reports are off unless the user sets CASEMAP_REPORT_URL (their own collector) or
 * CASEMAP_REPORT=on (the maintainers' collector, built into released copies). CASEMAP_REPORT=off
 * turns everything off. `casemap feedback`, which the user types on purpose, also goes to the
 * built-in collector when no other is set.
 *
 * A report never holds case text, prompts, model replies, run files or keys: only the casemap
 * version, the command name, the platform, and the error with home and working folders replaced
 * and anything that looks like a key removed.
 */

export const VERSION: string = (pkg as { version: string }).version;
const MAX_TEXT = 2000;

declare const CASEMAP_BUILTIN_REPORT_URL: string | undefined;
/** The maintainers' collector, set when a release is built (empty in a copy built from source). */
export const BUILTIN_REPORT_URL: string | undefined = typeof CASEMAP_BUILTIN_REPORT_URL === 'string' && CASEMAP_BUILTIN_REPORT_URL ? CASEMAP_BUILTIN_REPORT_URL : undefined;

export interface ReportPayload {
  schema: 1;
  kind: 'crash' | 'feedback';
  casemap: string;
  command: string;
  node: string;
  platform: string;
  arch: string;
  /** Groups the same bug across reports (hash of the error type and its top stack frames). */
  fingerprint: string;
  error?: { name: string; message: string; stack: string };
  message?: string;
}

export interface ReportTarget {
  url: string;
  token?: string;
}

/** Where to send crash reports; undefined when reporting is off (the default). */
export function reportTarget(env: Record<string, string | undefined> = process.env, builtin: string | undefined = BUILTIN_REPORT_URL): ReportTarget | undefined {
  const mode = env['CASEMAP_REPORT']?.trim().toLowerCase();
  if (mode === 'off') return undefined;
  const own = env['CASEMAP_REPORT_URL']?.trim();
  if (own) return checkTarget(own, env);
  return mode === 'on' && builtin ? checkTarget(builtin, {}) : undefined;
}

/** Where `casemap feedback` goes: the user's collector, else the built-in one. */
export function feedbackTarget(env: Record<string, string | undefined> = process.env, builtin: string | undefined = BUILTIN_REPORT_URL): ReportTarget | undefined {
  if (env['CASEMAP_REPORT']?.trim().toLowerCase() === 'off') return undefined;
  const own = env['CASEMAP_REPORT_URL']?.trim();
  if (own) return checkTarget(own, env);
  return builtin ? checkTarget(builtin, {}) : undefined;
}

function checkTarget(url: string, env: Record<string, string | undefined>): ReportTarget | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  // Reports go over HTTPS, except to a collector on this machine.
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return undefined;
  const token = env['CASEMAP_REPORT_TOKEN']?.trim();
  return token ? { url: parsed.toString(), token } : { url: parsed.toString() };
}

/** Folder casemap runs from (the CLI bundle), hidden in reports like the other paths. */
const INSTALL_DIR = process.argv[1] ? dirname(process.argv[1]) : '';

/** Removes personal paths and anything that looks like a secret, and caps the length. */
export function scrub(text: string, cwd: string = process.cwd(), home: string = homedir(), install: string = INSTALL_DIR): string {
  let out = text;
  const swap = (from: string, to: string): void => {
    if (!from || from.length < 3) return;
    for (const variant of new Set([from, from.replace(/\\/g, '/'), from.replace(/\//g, '\\')])) out = out.split(variant).join(to);
  };
  swap(install, '<casemap>');
  swap(cwd, '<cwd>');
  swap(home, '~');
  out = out
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, '<secret>')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1<secret>')
    .replace(/((?:api[_-]?key|token|password|secret)["'\s:=]+)[^\s"',;]{6,}/gi, '$1<secret>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}…` : out;
}

export function crashPayload(err: unknown, command: string): ReportPayload {
  const e = err instanceof Error ? err : new Error(String(err));
  const stack = scrub(e.stack ?? '');
  const frames = stack.split('\n').filter((l) => l.trim().startsWith('at ')).slice(0, 4)
    .map((l) => l.replace(/:\d+:\d+\)?$/, '').trim());
  return {
    ...base('crash', command),
    fingerprint: createHash('sha1').update(`${e.name}\n${frames.join('\n')}`).digest('hex').slice(0, 16),
    error: { name: e.name, message: scrub(e.message), stack },
  };
}

export function feedbackPayload(message: string): ReportPayload {
  return {
    ...base('feedback', 'feedback'),
    fingerprint: createHash('sha1').update(`feedback\n${message}`).digest('hex').slice(0, 16),
    message: scrub(message),
  };
}

function base(kind: ReportPayload['kind'], command: string): Omit<ReportPayload, 'fingerprint'> {
  return { schema: 1, kind, casemap: VERSION, command: command.slice(0, 40), node: process.versions.node, platform: process.platform, arch: process.arch };
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Sends a report; never throws. Returns the report id given by the collector, or an error text. */
export async function sendReport(target: ReportTarget, payload: ReportPayload, fetchImpl?: FetchLike): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (target.token) headers['authorization'] = `Bearer ${target.token}`;
  try {
    const res = await doFetch(new URL('v1/reports', target.url.endsWith('/') ? target.url : `${target.url}/`).toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4000),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const id = (JSON.parse(text) as { id?: unknown }).id;
    return { ok: true, id: typeof id === 'string' ? id : '?' };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
