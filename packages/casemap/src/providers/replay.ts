import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { normalize } from '../normalize.js';
import type { ProviderConfig } from '../config.js';
import { parseTrace } from '../criteria.js';
import type { CompletionRequest, Provider, Reply } from './types.js';

/**
 * Recorded replies, for demos and tests without calling a model.
 * The file maps a case id, or the user's last message, to a reply or a list of replies
 * (attempt n gets item n, wrapping around). A reply is text, or {text, trace} to replay a multi-agent run.
 */
export function replayProvider(p: ProviderConfig, dir: string): Provider {
  const path = resolve(dir, p.file ?? '');
  const raw = load(readFileSync(path, 'utf8'), { filename: path });
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${path}: expected a mapping`);
  const byKey = new Map<string, Reply[]>();
  const toReply = (v: unknown): Reply => {
    if (typeof v === 'object' && v !== null && typeof (v as { text?: unknown }).text === 'string') {
      const r: Reply = { text: (v as { text: string }).text };
      const trace = parseTrace((v as { trace?: unknown }).trace);
      if (trace) r.trace = trace;
      return r;
    }
    return { text: String(v) };
  };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const list = Array.isArray(v) ? v.map(toReply) : [toReply(v)];
    byKey.set(k, list);
    byKey.set(normalize(k), list);
  }
  return {
    name: 'replay',
    ...(p.model ? { model: p.model } : {}),
    complete(req: CompletionRequest): Promise<Reply> {
      const last = req.messages[req.messages.length - 1]?.content ?? '';
      const list = (req.caseId ? byKey.get(req.caseId) : undefined) ?? byKey.get(last) ?? byKey.get(normalize(last));
      if (!list || list.length === 0) return Promise.reject(new Error(`no recorded reply for "${last.slice(0, 60)}"`));
      return Promise.resolve(list[(req.attempt ?? 0) % list.length] ?? { text: '' });
    },
  };
}
