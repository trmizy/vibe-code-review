import { UserError } from './config.js';
import type { Proposal } from './expand.js';
import { runTree, type RunOptions } from './run.js';
import { effectiveRubric, parseRubric } from './tree.js';
import type { CaseDef, CaseNode, CaseResult, CaseTree, RunFile } from './types.js';

/**
 * `casemap try <proposal>`: runs the proposed cases on the system under test before a person
 * reviews them, and writes what happened next to each item. A proposed case that already fails
 * shows a gap; one that passes adds little. Nothing is saved as a run.
 */

export interface TriedResult {
  status: 'pass' | 'fail' | 'error';
  /** Attempts that passed, out of those that got a reply. */
  passes: number;
  attempts: number;
  /** Criteria that failed in at least one attempt. */
  failed?: string[];
  /** Start of a reply (a failing one when there is one), to judge whether the system or the criterion is wrong. */
  reply?: string;
  error?: string;
}

/** Where a tried case came from in the proposal. */
export type TryRef = { caseId: string; kind: 'case'; index: number } | { caseId: string; kind: 'leaf'; index: number; caseIndex: number };

export interface ProposalTree {
  /** The real tree's nodes plus the proposed situations; `cases` holds only the proposed cases. */
  tree: CaseTree;
  refs: TryRef[];
}

const REPLY_CHARS = 300;

/**
 * Builds a tree in which the proposed cases can run: proposed ways to say the target go under the
 * target (its inherited criteria apply), proposed situations become nodes under their parent with
 * their draft criteria. With `keptOnly`, only items marked `keep: true`.
 */
export function proposalTree(tree: CaseTree, proposal: Proposal, keptOnly = false): ProposalTree {
  const target = tree.byId.get(proposal.target);
  if (!target) throw new UserError(`Node "${proposal.target}" is no longer in the case tree`);
  const byId = new Map(tree.byId);
  const cases: CaseDef[] = [];
  const refs: TryRef[] = [];
  const errors: string[] = [];
  let n = 0;
  const add = (nodeId: string, input: string): string => {
    const id = `${nodeId}#try-${++n}`;
    cases.push({ id, nodeId, messages: [{ role: 'user', content: input }], rubric: [] });
    return id;
  };

  proposal.cases.forEach((c, index) => {
    if (!c || typeof c.input !== 'string' || !c.input.trim() || (keptOnly && c.keep !== true)) return;
    // A case meant for a situation under the target runs there, with that situation's criteria.
    const where = typeof c.situation === 'string' && c.situation.startsWith(`${target.id}/`) && tree.byId.has(c.situation) ? c.situation : target.id;
    refs.push({ caseId: add(where, c.input), kind: 'case', index });
  });

  proposal.leaves.forEach((l, index) => {
    if (!l || (keptOnly && l.keep !== true)) return;
    const title = typeof l.title === 'string' && l.title ? l.title : `situation ${index + 1}`;
    const parent = typeof l.parent === 'string' ? tree.byId.get(l.parent) : undefined;
    if (!parent) {
      errors.push(`situation "${title}": parent "${String(l.parent)}" is not in the case tree`);
      return;
    }
    const rubric = parseRubric(Array.isArray(l.rubric) ? l.rubric : [], `situation "${title}"`, errors);
    // A separate node even when the id is taken, so the draft criteria never mix with a real leaf's.
    let id = `${parent.id}/${String(l.id ?? '') || 'new'}`;
    while (byId.has(id)) id += '~try';
    const node: CaseNode = { id, key: id.slice(parent.id.length + 1), title, parentId: parent.id, dims: l.dims ?? {}, rubric, cases: [], children: [], file: '(proposal)' };
    byId.set(id, node);
    (Array.isArray(l.cases) ? l.cases : []).forEach((input, caseIndex) => {
      if (typeof input !== 'string' || !input.trim()) return;
      refs.push({ caseId: add(id, input), kind: 'leaf', index, caseIndex });
    });
  });

  if (errors.length) throw new UserError(`Fix the proposal first:\n  ${errors.join('\n  ')}`);
  return { tree: { roots: tree.roots, byId, cases }, refs };
}

export function triedResult(c: CaseResult): TriedResult {
  const replied = c.attempts.filter((a) => !a.error);
  const out: TriedResult = { status: c.status, passes: c.passes, attempts: replied.length };
  const failed = [...new Set(replied.flatMap((a) => a.checks.filter((k) => !k.pass).map((k) => k.label)))];
  if (failed.length) out.failed = failed;
  const shown = replied.find((a) => !a.pass) ?? replied[0];
  if (shown) {
    const text = shown.refusal ? '(declined to answer)' : shown.output.replace(/\s+/g, ' ').trim();
    out.reply = text.length > REPLY_CHARS ? `${text.slice(0, REPLY_CHARS)}...` : text;
  }
  if (c.status === 'error') out.error = c.attempts.find((a) => a.error)?.error ?? 'no reply';
  return out;
}

export interface TrySummary {
  tried: number;
  pass: number;
  fail: number;
  error: number;
  /** Failing items, for the console: where, what was said, the result. */
  failing: { where: string; input: string; result: TriedResult }[];
}

/** Writes each result next to its item (replacing older results) and counts them. */
export function applyTried(proposal: Proposal, run: RunFile, refs: TryRef[], on: string, now = new Date()): TrySummary {
  for (const c of proposal.cases) if (c) delete c.tried;
  for (const l of proposal.leaves) if (l) delete l.tried;
  const byId = new Map(run.cases.map((c) => [c.id, c]));
  const summary: TrySummary = { tried: 0, pass: 0, fail: 0, error: 0, failing: [] };
  for (const ref of refs) {
    const c = byId.get(ref.caseId);
    if (!c) continue;
    const result = triedResult(c);
    summary.tried++;
    summary[result.status]++;
    if (ref.kind === 'case') {
      const item = proposal.cases[ref.index];
      if (!item) continue;
      item.tried = result;
      if (result.status === 'fail') summary.failing.push({ where: 'new way to say it', input: item.input, result });
    } else {
      const leaf = proposal.leaves[ref.index];
      if (!leaf) continue;
      const list = leaf.tried ?? leaf.cases.map(() => null);
      list[ref.caseIndex] = result;
      leaf.tried = list;
      if (result.status === 'fail') summary.failing.push({ where: `${leaf.parent}/${leaf.id}`, input: leaf.cases[ref.caseIndex] ?? '', result });
    }
  }
  proposal.tried = { at: now.toISOString(), model: on, repeats: run.repeats };
  return summary;
}

/** Runs the proposal's cases (all, or only kept ones) and writes the results into it. */
export async function tryProposal(tree: CaseTree, proposal: Proposal, opts: Omit<RunOptions, 'only' | 'label' | 'harness'>, keptOnly = false): Promise<TrySummary> {
  const built = proposalTree(tree, proposal, keptOnly);
  if (built.refs.length === 0) throw new UserError(keptOnly ? 'Nothing is marked "keep: true" in the proposal' : 'The proposal has no case to try');
  if (!opts.judge && built.tree.cases.some((c) => effectiveRubric(built.tree, c).some((r) => r.kind === 'judge'))) {
    throw new UserError('Some criteria use "judge" but the config has no "judge" provider');
  }
  const run: RunFile = await runTree(built.tree, opts);
  const on = `${opts.target.name}${opts.target.model ? ` / ${opts.target.model}` : ''}`;
  return applyTried(proposal, run, built.refs, on, opts.now);
}
