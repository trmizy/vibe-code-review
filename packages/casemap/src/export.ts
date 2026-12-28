import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError } from './config.js';
import type { Attempt, CaseResult, ChatMessage, CheckResult, RunFile } from './types.js';

/**
 * `casemap export <run>`: training data from a run.
 *
 * Answers that met every criterion become fine-tuning samples; a passing and a failing answer to the
 * same case become a preference pair. Whole leaves are held out (never written to the training files)
 * so that, after training, `casemap diff --split` can tell "learned the rule" (held-out leaves pass)
 * from "memorised the cases" (only trained leaves pass) and from "forgot" (other leaves broke).
 */

export type ExportFormat = 'openai' | 'trl';
export type Split = 'train' | 'heldout' | 'nodata';

export interface ExportOptions {
  /** Node ids to hold out (with everything below them). When set, nothing is picked automatically. */
  holdout?: string[];
  /** Share of leaves to hold out when `holdout` is not set (default 0.2; 0 turns it off). */
  holdoutShare?: number;
  /** Changes which leaves are picked automatically (default "casemap"). */
  seed?: string;
  /** Different passing answers kept per case (default 1). */
  perCase?: number;
  /** Most samples per leaf, so one leaf does not drown the others (default 0 = no limit). */
  maxPerLeaf?: number;
  /** Keep answers a fallback model gave after a refusal (default false: they are another model's). */
  includeFallback?: boolean;
  /** Put the run's system prompt in each sample (default true). */
  system?: boolean;
  /** An older run: its failing answers pair with this run's passing answers to the same case. */
  base?: RunFile;
  /**
   * Data for one agent or tool of a multi-agent system instead of the final reply: its input and output
   * from the trace, where every rule on that step passed. Needs `step:` rules and traces with "input".
   */
  step?: string;
}

export interface Sample {
  caseId: string;
  nodeId: string;
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  answer: string;
  /** Kinds of the criteria the answer met. */
  checkedBy: string[];
  servedBy?: string;
}

export interface Pair {
  caseId: string;
  nodeId: string;
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  chosen: string;
  rejected: string;
  /** Criteria the rejected answer missed. */
  missed: string[];
  source: 'same-run' | 'base-run';
}

export interface LeafInfo {
  split: Split;
  title: string;
  cases: number;
  samples: number;
  pairs: number;
}

export interface ExportManifest {
  format: 'casemap-export';
  version: 1;
  run: string;
  label?: string;
  base?: string;
  createdAt: string;
  target: { provider: string; model?: string; systemHash: string; harnessHash?: string };
  systemIncluded: boolean;
  /** Set when the samples are one step's input and output (export --step). */
  step?: string;
  holdout: { mode: 'explicit' | 'auto' | 'none'; share?: number; seed?: string; nodes: string[] };
  leaves: Record<string, LeafInfo>;
  counts: {
    train: number;
    heldout: number;
    preference: number;
    /** Answers that met only keyword or regex criteria (no judge): read them before training. */
    keywordOnly: number;
    skipped: { error: number; refusal: number; fallback: number; unchecked: number; duplicate: number; capped: number };
  };
}

export interface ExportResult {
  train: Sample[];
  heldout: Sample[];
  preference: Pair[];
  manifest: ExportManifest;
}

type Msg = Sample['messages'][number];

export function buildExport(run: RunFile, opts: ExportOptions = {}, now = new Date()): ExportResult {
  const perCase = opts.perCase ?? 1;
  const system = opts.system !== false && run.target.system ? run.target.system : undefined;
  const skipped = { error: 0, refusal: 0, fallback: 0, unchecked: 0, duplicate: 0, capped: 0 };
  const nodes = new Map(run.nodes.map((n) => [n.id, n]));
  const prefix = (c: CaseResult): Msg[] => [...(system ? [{ role: 'system' as const, content: system }] : []), ...c.messages.map((m: ChatMessage) => ({ ...m }))];

  const usable = (a: Attempt): boolean => {
    if (a.error) skipped.error++;
    else if (a.refusal) skipped.refusal++;
    else if (a.fallback && !opts.includeFallback) skipped.fallback++;
    else if (!a.output.trim()) skipped.unchecked++;
    else return true;
    return false;
  };
  /** One thing to learn from in an attempt: the final reply, or (with `step`) each output of that step. */
  interface View { prompt: Msg[]; answer: string; pass: boolean; checks: CheckResult[] }
  const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
  const views = (c: CaseResult, a: Attempt): View[] => {
    if (!opts.step) return [{ prompt: prefix(c), answer: a.output, pass: a.pass, checks: a.checks }];
    const step = opts.step;
    const checks = a.checks.filter((k) => k.step !== undefined && same(k.step, step));
    return (a.trace ?? [])
      .filter((t) => same(t.name, step) && t.input !== undefined && (t.output ?? '').trim() !== '')
      .map((t) => ({ prompt: [{ role: 'user' as const, content: t.input as string }], answer: t.output as string, pass: checks.length > 0 && checks.every((k) => k.pass), checks }));
  };
  /** A failing answer is a fair "rejected" only if a criterion really judged it (not a judge outage). */
  const fairlyFailed = (v: View): boolean => !v.pass && v.answer.trim() !== '' && v.checks.some((k) => !k.pass && !/^judge (failed|answer unreadable)/.test(k.detail ?? ''));
  const replied = (a: Attempt): boolean => !a.error && !a.refusal;

  // Samples per case, before the split.
  const byCase = new Map<string, Sample[]>();
  // Across the whole export: the same line twice teaches nothing more.
  const seen = new Set<string>();
  for (const c of run.cases) {
    const list: Sample[] = [];
    for (const a of c.attempts) {
      if (!usable(a)) continue;
      const vs = views(c, a);
      if (opts.step && vs.length === 0) skipped.unchecked++;
      for (const v of vs) {
        if (!v.pass) continue;
        if (v.checks.length === 0) {
          skipped.unchecked++;
          continue;
        }
        const key = JSON.stringify([v.prompt, v.answer.trim()]);
        if (seen.has(key)) {
          skipped.duplicate++;
          continue;
        }
        seen.add(key);
        if (list.length >= perCase) {
          skipped.capped++;
          continue;
        }
        const s: Sample = {
          caseId: c.id, nodeId: c.nodeId, messages: [...v.prompt, { role: 'assistant', content: v.answer }],
          answer: v.answer, checkedBy: [...new Set(v.checks.map((k) => k.kind))],
        };
        if (a.servedBy) s.servedBy = a.servedBy;
        list.push(s);
      }
    }
    byCase.set(c.id, list);
  }

  // Leaves: every node that has cases in the run.
  const leafIds = [...new Set(run.cases.map((c) => c.nodeId))];
  const withData = leafIds.filter((id) => run.cases.some((c) => c.nodeId === id && (byCase.get(c.id)?.length ?? 0) > 0));
  const held = new Set<string>();
  let mode: ExportManifest['holdout']['mode'] = 'none';
  const share = opts.holdoutShare ?? 0.2;
  const seed = opts.seed ?? 'casemap';
  if (opts.holdout?.length) {
    mode = 'explicit';
    for (const h of opts.holdout) {
      if (!nodes.has(h) && !leafIds.includes(h)) throw new UserError(`--holdout: no node "${h}" in run ${run.id}`);
      for (const id of leafIds) if (id === h || id.startsWith(`${h}/`)) held.add(id);
    }
  } else if (share > 0) {
    mode = 'auto';
    for (const id of pickHoldout(withData, (id) => nodes.get(id)?.parentId, share, seed)) held.add(id);
  }

  const train: Sample[] = [];
  const heldout: Sample[] = [];
  const leaves: Record<string, LeafInfo> = {};
  for (const id of leafIds) {
    const cases = run.cases.filter((c) => c.nodeId === id);
    let samples = cases.flatMap((c) => byCase.get(c.id) ?? []);
    const split: Split = held.has(id) ? 'heldout' : samples.length ? 'train' : 'nodata';
    if (split === 'train' && opts.maxPerLeaf && samples.length > opts.maxPerLeaf) {
      skipped.capped += samples.length - opts.maxPerLeaf;
      samples = samples.slice(0, opts.maxPerLeaf);
    }
    (split === 'heldout' ? heldout : train).push(...samples);
    leaves[id] = { split, title: nodes.get(id)?.title ?? id, cases: cases.length, samples: samples.length, pairs: 0 };
  }

  // Preference pairs, only from leaves that are trained on.
  const preference: Pair[] = [];
  const baseById = new Map((opts.base?.cases ?? []).map((c) => [c.id, c]));
  for (const c of run.cases) {
    const leaf = leaves[c.nodeId];
    if (leaf?.split !== 'train') continue;
    const chosen = byCase.get(c.id)?.[0];
    if (!chosen) continue;
    const prompt = JSON.stringify(chosen.messages.slice(0, -1));
    const rejectedOf = (cr: CaseResult | undefined, source: Pair['source']): { v: View; source: Pair['source'] }[] =>
      (cr?.attempts ?? []).filter(replied).flatMap((a) => views(cr as CaseResult, a)).filter((v) => fairlyFailed(v) && JSON.stringify(v.prompt) === prompt).map((v) => ({ v, source }));
    const rejected = [...rejectedOf(c, 'same-run'), ...rejectedOf(baseById.get(c.id), 'base-run')];
    const seen = new Set<string>();
    for (const r of rejected) {
      const key = r.v.answer.trim();
      if (seen.has(key) || key === chosen.answer.trim()) continue;
      if (seen.size >= perCase) break;
      seen.add(key);
      preference.push({
        caseId: c.id, nodeId: c.nodeId, messages: chosen.messages.slice(0, -1), chosen: chosen.answer, rejected: r.v.answer,
        missed: r.v.checks.filter((k) => !k.pass).map((k) => k.label), source: r.source,
      });
      leaf.pairs++;
    }
  }

  const keywordOnly = [...train, ...heldout].filter((s) => !s.checkedBy.includes('judge')).length;
  const manifest: ExportManifest = {
    format: 'casemap-export', version: 1, run: run.id, createdAt: now.toISOString(),
    target: { provider: run.target.provider, systemHash: run.target.systemHash },
    systemIncluded: Boolean(system),
    holdout: { mode, nodes: [...held].sort() },
    leaves,
    counts: { train: train.length, heldout: heldout.length, preference: preference.length, keywordOnly, skipped },
  };
  if (run.label) manifest.label = run.label;
  if (opts.base) manifest.base = opts.base.id;
  if (opts.step) {
    manifest.step = opts.step;
    manifest.systemIncluded = false;
  }
  if (run.target.model) manifest.target.model = run.target.model;
  if (run.target.harnessHash) manifest.target.harnessHash = run.target.harnessHash;
  if (mode === 'auto') {
    manifest.holdout.share = share;
    manifest.holdout.seed = seed;
  }
  return { train, heldout, preference, manifest };
}

/**
 * Picks about `share` of the leaves, by a hash of their id (stable from run to run), and only leaves
 * whose parent keeps at least one other leaf for training: a held-out leaf then tests whether the
 * rule of its parent was learned from its siblings.
 */
export function pickHoldout(leaves: string[], parentOf: (id: string) => string | undefined, share: number, seed: string): string[] {
  const groups = new Map<string, string[]>();
  for (const id of leaves) {
    const p = parentOf(id) ?? '';
    groups.set(p, [...(groups.get(p) ?? []), id]);
  }
  const want = Math.max(1, Math.round(share * leaves.length));
  const rank = (id: string): string => createHash('sha1').update(`${seed}\n${id}`).digest('hex');
  const candidates = leaves.filter((id) => (groups.get(parentOf(id) ?? '')?.length ?? 0) >= 2).sort((a, b) => rank(a).localeCompare(rank(b)));
  const takenPerParent = new Map<string, number>();
  const out: string[] = [];
  for (const id of candidates) {
    if (out.length >= want) break;
    const p = parentOf(id) ?? '';
    const taken = takenPerParent.get(p) ?? 0;
    if (taken + 1 >= (groups.get(p)?.length ?? 0)) continue;
    takenPerParent.set(p, taken + 1);
    out.push(id);
  }
  return out;
}

const sftLine = (s: Sample): unknown => ({ messages: s.messages });

function pairLine(p: Pair, format: ExportFormat): unknown {
  if (format === 'trl') {
    return { prompt: p.messages, chosen: [{ role: 'assistant', content: p.chosen }], rejected: [{ role: 'assistant', content: p.rejected }] };
  }
  return { input: { messages: p.messages }, preferred_output: [{ role: 'assistant', content: p.chosen }], non_preferred_output: [{ role: 'assistant', content: p.rejected }] };
}

const jsonl = (rows: unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');

/**
 * Writes train.jsonl, heldout.jsonl, preference.jsonl (each with a line-by-line .meta.jsonl that says
 * which case and leaf a line came from) and manifest.json. The data files hold only the fields the
 * trainers expect, so they can be uploaded as they are.
 */
export function writeExport(dir: string, result: ExportResult, format: ExportFormat = 'openai'): string[] {
  if (existsSync(join(dir, 'manifest.json'))) throw new UserError(`${dir} already holds an export; pick another --out`);
  mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  const write = (name: string, text: string): void => {
    writeFileSync(join(dir, name), text, 'utf8');
    files.push(join(dir, name));
  };
  const meta = (s: Sample): unknown => ({ caseId: s.caseId, nodeId: s.nodeId, checkedBy: s.checkedBy, ...(s.servedBy ? { servedBy: s.servedBy } : {}) });
  write('train.jsonl', jsonl(result.train.map(sftLine)));
  write('train.meta.jsonl', jsonl(result.train.map(meta)));
  write('heldout.jsonl', jsonl(result.heldout.map(sftLine)));
  write('heldout.meta.jsonl', jsonl(result.heldout.map(meta)));
  write('preference.jsonl', jsonl(result.preference.map((p) => pairLine(p, format))));
  write('preference.meta.jsonl', jsonl(result.preference.map((p) => ({ caseId: p.caseId, nodeId: p.nodeId, source: p.source, missed: p.missed }))));
  write('manifest.json', JSON.stringify({ ...result.manifest, fileFormat: format }, null, 2) + '\n');
  return files;
}

export function readManifest(path: string): ExportManifest {
  const file = existsSync(join(path, 'manifest.json')) ? join(path, 'manifest.json') : path;
  let data: Partial<ExportManifest>;
  try {
    data = JSON.parse(readFileSync(file, 'utf8')) as Partial<ExportManifest>;
  } catch (e) {
    throw new UserError(`Cannot read export manifest ${file}: ${(e as Error).message}`);
  }
  if (data.format !== 'casemap-export' || data.version !== 1 || !data.leaves) throw new UserError(`${file} is not a casemap export manifest`);
  return data as ExportManifest;
}

export interface SplitRow {
  split: Split | 'new';
  leaves: number;
  /** Cases compared (no error in either run). */
  compared: number;
  passBefore: number;
  passAfter: number;
  regressed: number;
  fixed: number;
}

/**
 * Pass counts per part of an export, for two runs (usually: the run the export came from, and a run
 * of the trained model). "new" holds cases of leaves the export did not know.
 */
export function splitSummary(cases: { nodeId: string; change: string }[], manifest: ExportManifest): SplitRow[] {
  const rows = new Map<SplitRow['split'], SplitRow & { leafSet: Set<string> }>();
  for (const s of ['train', 'heldout', 'nodata', 'new'] as const) rows.set(s, { split: s, leaves: 0, compared: 0, passBefore: 0, passAfter: 0, regressed: 0, fixed: 0, leafSet: new Set() });
  for (const c of cases) {
    if (c.change === 'notCompared') continue;
    const row = rows.get(manifest.leaves[c.nodeId]?.split ?? 'new');
    if (!row) continue;
    row.leafSet.add(c.nodeId);
    row.compared++;
    if (c.change === 'stillPassing' || c.change === 'regressed') row.passBefore++;
    if (c.change === 'stillPassing' || c.change === 'fixed') row.passAfter++;
    if (c.change === 'regressed') row.regressed++;
    if (c.change === 'fixed') row.fixed++;
  }
  return [...rows.values()].filter((r) => r.compared > 0).map(({ leafSet, ...r }) => ({ ...r, leaves: leafSet.size }));
}

const SPLIT_TEXT: Record<SplitRow['split'], string> = {
  train: 'Trained on      ',
  heldout: 'Held out        ',
  nodata: 'No training data',
  new: 'Not in export   ',
};

export function formatSplit(rows: SplitRow[], manifest: ExportManifest): string {
  const lines = [`\nBy export ${manifest.run}${manifest.label ? ` [${manifest.label}]` : ''}:`];
  for (const r of rows) {
    lines.push(`  ${SPLIT_TEXT[r.split]}  ${r.passBefore}/${r.compared} -> ${r.passAfter}/${r.compared}   ${r.fixed} fixed, ${r.regressed} broke   (${r.leaves} leaves)`);
  }
  const get = (s: SplitRow['split']): SplitRow | undefined => rows.find((r) => r.split === s);
  const tr = get('train');
  const ho = get('heldout');
  if (ho && tr) {
    const gainTrain = tr.passAfter - tr.passBefore;
    const gainHeld = ho.passAfter - ho.passBefore;
    if (gainTrain > 0 && gainHeld <= 0) lines.push('  Trained leaves improved but held-out leaves did not: the model may have learned the cases, not the rule.');
    else if (gainHeld > 0) lines.push('  Held-out leaves improved too: some of the rule carried over to situations it was not trained on.');
  }
  const broke = rows.reduce((n, r) => n + r.regressed, 0);
  if (broke) lines.push(`  ${broke} case(s) broke. Broken cases outside the trained leaves are a sign of forgetting.`);
  return lines.join('\n') + '\n';
}
