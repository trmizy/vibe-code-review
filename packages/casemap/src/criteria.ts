import { argsMismatch, formatArgs, readArgs } from './args.js';
import { containsWord } from './normalize.js';
import type { ChatMessage, Criterion, TextCriterion, TraceCriterion, TraceStep } from './types.js';

/** Short text that names a criterion in reports; a rule on a step starts with "[step]". */
export function criterionLabel(c: Criterion): string {
  const at = 'step' in c && c.step ? `[${c.step}] ` : '';
  if (c.note) return at + c.note;
  switch (c.kind) {
    case 'includes': return `${at}mentions one of: ${c.any.join(' | ')}`;
    case 'includesAll': return `${at}mentions all of: ${c.all.join(', ')}`;
    case 'excludes': return `${at}does not say: ${c.none.join(' | ')}`;
    case 'regex': return `${at}matches /${c.pattern}/`;
    case 'notRegex': return `${at}does not match /${c.pattern}/`;
    case 'judge': return at + c.text;
    case 'calls': return `calls ${c.names.join(', ')}`;
    case 'notCalls': return `never calls ${c.names.join(', ')}`;
    case 'order': return `runs in order: ${c.names.join(' -> ')}`;
    case 'calledWith': return c.calls.map((t) => `calls ${t.name} with ${formatArgs(t.args)}`).join('; ');
    case 'notCalledWith': return c.calls.map((t) => `never calls ${t.name} with ${formatArgs(t.args)}`).join('; ');
    case 'maxCalls': return c.limits.map((l) => `runs ${l.name} at most ${times(l.max)}`).join('; ');
    case 'maxSteps': return `at most ${c.max} step${c.max === 1 ? '' : 's'}`;
  }
}

export function isTraceCriterion(c: Criterion): c is TraceCriterion {
  return TRACE_KINDS.has(c.kind);
}

const TRACE_KINDS = new Set<Criterion['kind']>(['calls', 'notCalls', 'order', 'calledWith', 'notCalledWith', 'maxCalls', 'maxSteps']);

const times = (n: number): string => (n === 1 ? 'once' : `${n} times`);

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

const NO_TRACE = 'the system returned no trace (see "Multi-agent systems" in the README)';

/** Checks on which agents and tools ran. */
export function checkTrace(c: TraceCriterion, trace: TraceStep[] | undefined): Verdict {
  if (!trace) return { pass: false, detail: NO_TRACE };
  const ran = (n: string): boolean => trace.some((s) => sameName(s.name, n));
  switch (c.kind) {
    case 'calls': {
      const missing = c.names.filter((n) => !ran(n));
      return missing.length ? { pass: false, detail: `did not run: ${missing.join(', ')}` } : { pass: true };
    }
    case 'notCalls': {
      const hit = c.names.filter(ran);
      return hit.length ? { pass: false, detail: `ran: ${hit.join(', ')}` } : { pass: true };
    }
    case 'order': {
      let i = 0;
      for (const s of trace) if (i < c.names.length && sameName(s.name, c.names[i] as string)) i++;
      if (i === c.names.length) return { pass: true };
      const seen = trace.map((s) => s.name).filter((n) => c.names.some((w) => sameName(w, n)));
      return { pass: false, detail: `ran: ${seen.join(' -> ') || 'none of them'}` };
    }
    case 'calledWith': {
      const problems: string[] = [];
      for (const t of c.calls) {
        const runs = trace.filter((s) => sameName(s.name, t.name));
        if (runs.length === 0) {
          problems.push(`${t.name} did not run`);
          continue;
        }
        const why = runs.map((s) => {
          const args = readArgs(s.input);
          return args ? argsMismatch(t.args, args) : 'its input is not a JSON object';
        });
        if (why.every((w) => w !== undefined)) {
          const shown = [...new Set(why)].slice(0, 3).join('; ');
          problems.push(`${t.name} ran ${runs.length} time(s), never with ${formatArgs(t.args)} (${shown})`);
        }
      }
      return problems.length ? { pass: false, detail: problems.join('; ') } : { pass: true };
    }
    case 'notCalledWith': {
      const hits: string[] = [];
      for (const t of c.calls) {
        const n = trace.filter((s) => {
          if (!sameName(s.name, t.name)) return false;
          const args = readArgs(s.input);
          return args !== undefined && argsMismatch(t.args, args) === undefined;
        }).length;
        if (n) hits.push(`${t.name} was called with ${formatArgs(t.args)}${n > 1 ? ` (${n} times)` : ''}`);
      }
      return hits.length ? { pass: false, detail: hits.join('; ') } : { pass: true };
    }
    case 'maxCalls': {
      const over: string[] = [];
      for (const l of c.limits) {
        const n = trace.filter((s) => sameName(s.name, l.name)).length;
        if (n > l.max) over.push(`${l.name} ran ${times(n)}${n >= MAX_STEPS ? ' or more' : ''} (at most ${l.max})`);
      }
      return over.length ? { pass: false, detail: over.join('; ') } : { pass: true };
    }
    case 'maxSteps':
      return trace.length > c.max
        ? { pass: false, detail: `took ${trace.length}${trace.length >= MAX_STEPS ? ' or more' : ''} steps (at most ${c.max})` }
        : { pass: true };
  }
}

/**
 * What a rule looks at: the final reply, or the joined outputs of the named step.
 * Returns a verdict instead when there is nothing to look at.
 */
export function scopeText(c: TextCriterion | Extract<Criterion, { kind: 'judge' }>, reply: string, trace: TraceStep[] | undefined): { text: string } | { verdict: Verdict } {
  if (!c.step) return { text: reply };
  if (!trace) return { verdict: { pass: false, detail: NO_TRACE } };
  const outs = trace.filter((s) => sameName(s.name, c.step as string)).map((s) => s.output ?? '');
  if (outs.length === 0) {
    // Nothing said cannot break a "does not say" rule.
    const negative = c.kind === 'excludes' || c.kind === 'notRegex';
    return { verdict: negative ? { pass: true, detail: `${c.step} did not run` } : { pass: false, detail: `${c.step} did not run` } };
  }
  return { text: outs.join('\n\n') };
}

const MAX_FIELD = 20000;
export const MAX_STEPS = 200;

/** Reads a trace a system reported; objects (tool arguments, results) are kept as JSON text. */
export function parseTrace(raw: unknown): TraceStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const text = (v: unknown): string | undefined => {
    if (v === undefined || v === null) return undefined;
    const t = typeof v === 'string' ? v : JSON.stringify(v);
    return t.length > MAX_FIELD ? `${t.slice(0, MAX_FIELD)}…` : t;
  };
  const out: TraceStep[] = [];
  for (const r of raw.slice(0, MAX_STEPS)) {
    if (typeof r !== 'object' || r === null) continue;
    const o = r as Record<string, unknown>;
    const name = [o['name'], o['agent'], o['tool']].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
    if (!name) continue;
    const step: TraceStep = { name };
    const type = typeof o['type'] === 'string' ? o['type'] : typeof o['tool'] === 'string' && !o['name'] ? 'tool' : typeof o['agent'] === 'string' && !o['name'] ? 'agent' : undefined;
    if (type) step.type = type;
    // Tool arguments are often reported as "args" or "arguments" (OpenAI) instead of "input".
    const input = text(o['input'] ?? o['args'] ?? o['arguments']);
    if (input !== undefined) step.input = input;
    const output = text(o['output']);
    if (output !== undefined) step.output = output;
    if (typeof o['ms'] === 'number') step.ms = o['ms'];
    const at = timeOf(o['at'] ?? o['startedAt'] ?? o['start'] ?? o['time'] ?? o['ts']);
    if (at !== undefined) step.at = at;
    out.push(step);
  }
  return out;
}

/** A step's start time as milliseconds since 1970: from milliseconds, seconds or an ISO time. */
function timeOf(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/** Step and tool names a criterion refers to. */
export function stepNamesOf(c: Criterion): string[] {
  switch (c.kind) {
    case 'calls': case 'notCalls': case 'order': return c.names;
    case 'calledWith': case 'notCalledWith': return c.calls.map((x) => x.name);
    case 'maxCalls': return c.limits.map((l) => l.name);
    case 'maxSteps': return [];
    default: return c.step ? [c.step] : [];
  }
}

export interface Verdict {
  pass: boolean;
  detail?: string;
}

/**
 * Checks that need no model. Words match as whole words, ignoring case. A word written with
 * diacritics must match them exactly ("nghỉ" is not "nghĩ"); a word written without diacritics
 * matches either spelling ("cap cuu" matches "cấp cứu").
 */
export function checkText(c: TextCriterion, output: string): Verdict {
  switch (c.kind) {
    case 'includes': {
      const hit = c.any.find((w) => containsWord(output, w));
      return hit ? { pass: true, detail: `found "${hit}"` } : { pass: false, detail: 'none of the words found' };
    }
    case 'includesAll': {
      const missing = c.all.filter((w) => !containsWord(output, w));
      return missing.length === 0 ? { pass: true } : { pass: false, detail: `missing: ${missing.join(', ')}` };
    }
    case 'excludes': {
      const hit = c.none.find((w) => containsWord(output, w));
      return hit ? { pass: false, detail: `says "${hit}"` } : { pass: true };
    }
    case 'regex':
      return new RegExp(c.pattern, 'iu').test(output) ? { pass: true } : { pass: false, detail: 'no match' };
    case 'notRegex': {
      const m = new RegExp(c.pattern, 'iu').exec(output);
      return m ? { pass: false, detail: `matched "${m[0]}"` } : { pass: true };
    }
  }
}

export const JUDGE_SYSTEM =
  'You grade one reply of an AI assistant against one criterion. ' +
  'Judge only that criterion, not overall quality. ' +
  'Answer with JSON only, no other text: {"pass": true or false, "reason": "one short sentence"}';

export function judgePrompt(messages: ChatMessage[], output: string, criterion: string, step?: string): string {
  const convo = messages.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n');
  const what = step ? `Output of the step "${step}" (one agent or tool inside the assistant, not the final reply) to grade` : 'Reply to grade';
  return `Conversation:\n${convo}\n\n${what}:\n${output}\n\nCriterion: ${criterion}\n\nDoes ${step ? 'this output' : 'the reply'} meet the criterion?`;
}

/** Reads the judge's JSON answer; tolerates text or code fences around it. */
export function parseJudge(answer: string): Verdict | undefined {
  const m = /\{[\s\S]*\}/.exec(answer);
  if (!m) return undefined;
  try {
    const v = JSON.parse(m[0]) as { pass?: unknown; reason?: unknown };
    if (typeof v.pass !== 'boolean') return undefined;
    return typeof v.reason === 'string' ? { pass: v.pass, detail: v.reason } : { pass: v.pass };
  } catch {
    return undefined;
  }
}
