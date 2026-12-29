import { createHash } from 'node:crypto';
import { checkText, checkTrace, criterionLabel, isTraceCriterion, JUDGE_SYSTEM, judgePrompt, parseJudge, scopeText, stepNamesOf } from './criteria.js';
import { effectiveRubric } from './tree.js';
import type { Provider } from './providers/index.js';
import type { Attempt, CaseDef, CaseResult, CaseTree, CheckResult, RunFile, RunNode } from './types.js';

export interface RunOptions {
  target: Provider;
  judge?: Provider;
  system?: string;
  repeats: number;
  passThreshold: number;
  concurrency: number;
  label?: string;
  /** Hash of the harness files (target.fingerprint), recorded so diff can tell the harness changed. */
  harness?: { hash: string; paths: string[] };
  /** Only cases whose node id equals or starts with one of these (e.g. "dau/nguc"). */
  only?: string[];
  onProgress?: (done: number, total: number) => void;
  now?: Date;
}

export function selectCases(tree: CaseTree, only?: string[]): CaseDef[] {
  if (!only || only.length === 0) return tree.cases;
  return tree.cases.filter((c) => only.some((p) => c.nodeId === p || c.nodeId.startsWith(`${p}/`)));
}

export interface RunPlan {
  cases: number;
  repeats: number;
  /** Requests to the system under test. */
  targetCalls: number;
  /** Most requests to the judge (one per judge rule per attempt; fewer when a reply is refused). */
  judgeCalls: number;
  /** Cases per top-level node, for a quick look at where the calls go. */
  byRoot: { id: string; cases: number; calls: number }[];
}

/** What `run` would send, without sending anything. */
export function planRun(tree: CaseTree, repeats: number, only?: string[]): RunPlan {
  const cases = selectCases(tree, only);
  let judgeCalls = 0;
  const roots = new Map<string, { cases: number; calls: number }>();
  for (const c of cases) {
    const judges = effectiveRubric(tree, c).filter((r) => r.kind === 'judge').length;
    judgeCalls += judges * repeats;
    const root = c.nodeId.split('/')[0] as string;
    const r = roots.get(root) ?? { cases: 0, calls: 0 };
    r.cases++;
    r.calls += repeats * (1 + judges);
    roots.set(root, r);
  }
  return {
    cases: cases.length, repeats, targetCalls: cases.length * repeats, judgeCalls,
    byRoot: [...roots.entries()].map(([id, r]) => ({ id, ...r })),
  };
}

/**
 * Step names the rules refer to that appear in no trace of the run. Rules saying such a step did
 * not run (notCalls, notCalledWith, maxCalls, excludes on the step) then pass without evidence:
 * the name may be wrong, or the system does not report that step. Empty when no attempt had a trace.
 */
export function unseenSteps(tree: CaseTree, results: CaseResult[]): string[] {
  const traces = results.flatMap((r) => r.attempts.map((a) => a.trace).filter((t) => t !== undefined));
  if (traces.length === 0) return [];
  const seen = new Set(traces.flat().map((s) => s.name.toLowerCase()));
  const byId = new Map(tree.cases.map((c) => [c.id, c]));
  const missing = new Map<string, string>();
  for (const r of results) {
    const c = byId.get(r.id);
    if (!c) continue;
    for (const crit of effectiveRubric(tree, c)) {
      for (const name of stepNamesOf(crit)) if (!seen.has(name.toLowerCase())) missing.set(name.toLowerCase(), name);
    }
  }
  return [...missing.values()];
}

export function systemHash(system: string | undefined): string {
  return createHash('sha256').update(system ?? '').digest('hex').slice(0, 12);
}

export async function runTree(tree: CaseTree, opts: RunOptions): Promise<RunFile> {
  const cases = selectCases(tree, opts.only);
  const needsJudge = cases.some((c) => effectiveRubric(tree, c).some((r) => r.kind === 'judge'));
  if (needsJudge && !opts.judge) throw new Error('Some criteria use "judge" but the config has no "judge" provider');

  const jobs: { c: CaseDef; attempt: number }[] = [];
  for (const c of cases) for (let a = 0; a < opts.repeats; a++) jobs.push({ c, attempt: a });
  const attempts = new Map<string, Attempt[]>();
  let done = 0;
  await pool(jobs, opts.concurrency, async ({ c, attempt }) => {
    const result = await runAttempt(tree, c, attempt, opts);
    const list = attempts.get(c.id) ?? [];
    list[attempt] = result;
    attempts.set(c.id, list);
    opts.onProgress?.(++done, jobs.length);
  });

  const results: CaseResult[] = cases.map((c) => summarize(c.id, c.nodeId, c.messages, attempts.get(c.id) ?? [], opts.passThreshold));

  const now = opts.now ?? new Date();
  const run: RunFile = {
    format: 'casemap-run',
    version: 1,
    id: runId(now, opts.label),
    createdAt: now.toISOString(),
    target: { provider: opts.target.name, systemHash: systemHash(opts.system) },
    repeats: opts.repeats,
    passThreshold: opts.passThreshold,
    nodes: snapshotNodes(tree),
    cases: results,
  };
  if (opts.label) run.label = opts.label;
  if (opts.target.model) run.target.model = opts.target.model;
  if (opts.system !== undefined) run.target.system = opts.system;
  if (opts.harness) {
    run.target.harnessHash = opts.harness.hash;
    run.target.fingerprint = opts.harness.paths;
  }
  return run;
}

/**
 * Pass rate over the attempts that got a reply. Attempts that errored (rate limit, network,
 * crash) count neither way; a case with no reply at all is "error", not "fail".
 */
export function summarize(id: string, nodeId: string, messages: CaseResult['messages'], list: Attempt[], passThreshold: number): CaseResult {
  const replied = list.filter((a) => !a.error);
  const passes = replied.filter((a) => a.pass).length;
  const errors = list.length - replied.length;
  const passRate = replied.length ? passes / replied.length : 0;
  const status: CaseResult['status'] = replied.length === 0 ? 'error' : passRate >= passThreshold - 1e-9 ? 'pass' : 'fail';
  return { id, nodeId, messages, attempts: list, passes, errors, passRate, status };
}

async function runAttempt(tree: CaseTree, c: CaseDef, attempt: number, opts: RunOptions): Promise<Attempt> {
  const rubric = effectiveRubric(tree, c);
  const start = Date.now();
  let reply;
  try {
    reply = await opts.target.complete({ ...(opts.system !== undefined ? { system: opts.system } : {}), messages: c.messages, caseId: c.id, attempt });
  } catch (e) {
    return { output: '', pass: false, checks: [], error: (e as Error).message, ms: Date.now() - start };
  }
  const ms = Date.now() - start;
  const checks: CheckResult[] = [];
  for (const [index, crit] of rubric.entries()) {
    const label = criterionLabel(crit);
    const at = isTraceCriterion(crit) ? { step: 'trace' } : crit.step ? { step: crit.step } : {};
    const push = (v: { pass: boolean; detail?: string }): void => {
      checks.push({ index, kind: crit.kind, label, ...at, ...v });
    };
    if (reply.refusal) {
      push({ pass: false, detail: 'model declined to answer' });
      continue;
    }
    if (isTraceCriterion(crit)) {
      push(checkTrace(crit, reply.trace));
      continue;
    }
    const scope = scopeText(crit, reply.text, reply.trace);
    if ('verdict' in scope) {
      push(scope.verdict);
      continue;
    }
    if (crit.kind !== 'judge') {
      push(checkText(crit, scope.text));
      continue;
    }
    try {
      const answer = await (opts.judge as Provider).complete({ system: JUDGE_SYSTEM, messages: [{ role: 'user', content: judgePrompt(c.messages, scope.text, crit.text, crit.step) }] });
      const v = parseJudge(answer.text);
      push(v ?? { pass: false, detail: `judge answer unreadable: ${answer.text.slice(0, 120)}` });
    } catch (e) {
      push({ pass: false, detail: `judge failed: ${(e as Error).message}` });
    }
  }
  const out: Attempt = { output: reply.text, pass: checks.every((k) => k.pass), checks, ms };
  if (reply.refusal) out.refusal = true;
  if (reply.servedBy) out.servedBy = reply.servedBy;
  if (reply.fallback) out.fallback = true;
  if (reply.trace) out.trace = reply.trace;
  return out;
}

function snapshotNodes(tree: CaseTree): RunNode[] {
  return [...tree.byId.values()].map((n) => ({ id: n.id, title: n.title, parentId: n.parentId, dims: n.dims, rubric: n.rubric }));
}

function runId(now: Date, label?: string): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const slug = label ? `-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}` : '';
  return `${stamp}${slug}`;
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}
