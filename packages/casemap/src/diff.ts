import type { CaseResult, RunFile, RunNode } from './types.js';

export type Change = 'regressed' | 'fixed' | 'stillFailing' | 'stillPassing';

export interface CaseChange {
  id: string;
  nodeId: string;
  input: string;
  change: Change;
  before: { passes: number; attempts: number };
  after: { passes: number; attempts: number };
  /** Some attempts passed and some failed in one of the runs: the change may be noise. */
  unstable: boolean;
}

export interface NodeChange {
  id: string;
  title: string;
  regressed: number;
  fixed: number;
  /** Cases compared in this node and below. */
  compared: number;
  passBefore: number;
  passAfter: number;
}

export interface RunDiff {
  base: string;
  head: string;
  systemChanged: boolean;
  modelChanged: boolean;
  cases: CaseChange[];
  regressed: CaseChange[];
  fixed: CaseChange[];
  /** Ids only in the base run (removed or skipped with --only). */
  onlyInBase: string[];
  /** Ids only in the head run (new cases). */
  onlyInHead: string[];
  /** Every node with at least one compared case below it, regressions first. */
  nodes: NodeChange[];
}

export function diffRuns(base: RunFile, head: RunFile): RunDiff {
  const baseById = new Map(base.cases.map((c) => [c.id, c]));
  const headIds = new Set(head.cases.map((c) => c.id));
  const cases: CaseChange[] = [];
  for (const h of head.cases) {
    const b = baseById.get(h.id);
    if (!b) continue;
    const change: Change = b.status === 'pass' ? (h.status === 'pass' ? 'stillPassing' : 'regressed') : h.status === 'pass' ? 'fixed' : 'stillFailing';
    cases.push({
      id: h.id,
      nodeId: h.nodeId,
      input: lastUser(h),
      change,
      before: { passes: b.passes, attempts: b.attempts.length },
      after: { passes: h.passes, attempts: h.attempts.length },
      unstable: isUnstable(b) || isUnstable(h),
    });
  }
  const nodes = nodeChanges(cases, head.nodes);
  return {
    base: base.id,
    head: head.id,
    systemChanged: base.target.systemHash !== head.target.systemHash,
    modelChanged: base.target.provider !== head.target.provider || base.target.model !== head.target.model,
    cases,
    regressed: cases.filter((c) => c.change === 'regressed'),
    fixed: cases.filter((c) => c.change === 'fixed'),
    onlyInBase: base.cases.filter((c) => !headIds.has(c.id)).map((c) => c.id),
    onlyInHead: head.cases.filter((c) => !baseById.has(c.id)).map((c) => c.id),
    nodes,
  };
}

function isUnstable(c: CaseResult): boolean {
  return c.passes > 0 && c.passes < c.attempts.length;
}

function lastUser(c: CaseResult): string {
  return [...c.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
}

function nodeChanges(cases: CaseChange[], nodes: RunNode[]): NodeChange[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const acc = new Map<string, NodeChange>();
  for (const c of cases) {
    // Count the case in its node and every ancestor, so a parent shows what happened below it.
    for (let id: string | undefined = c.nodeId; id; id = byId.get(id)?.parentId ?? parentOf(id)) {
      let n = acc.get(id);
      if (!n) {
        n = { id, title: byId.get(id)?.title ?? id, regressed: 0, fixed: 0, compared: 0, passBefore: 0, passAfter: 0 };
        acc.set(id, n);
      }
      n.compared++;
      if (c.change === 'regressed') n.regressed++;
      if (c.change === 'fixed') n.fixed++;
      if (c.change === 'stillPassing' || c.change === 'regressed') n.passBefore++;
      if (c.change === 'stillPassing' || c.change === 'fixed') n.passAfter++;
    }
  }
  return [...acc.values()].sort((a, b) => b.regressed - a.regressed || b.fixed - a.fixed || (a.id < b.id ? -1 : 1));
}

function parentOf(id: string): string | undefined {
  const i = id.lastIndexOf('/');
  return i > 0 ? id.slice(0, i) : undefined;
}

/** Text shown by `casemap diff`. */
export function formatDiff(d: RunDiff): string {
  const lines: string[] = [];
  lines.push(`Base ${d.base}  ->  head ${d.head}`);
  lines.push(`${d.systemChanged ? 'Prompt changed' : 'Same prompt'}, ${d.modelChanged ? 'model changed' : 'same model'}.`);
  const count = (k: string): number => d.cases.filter((c) => c.change === k).length;
  lines.push(`Broke: ${d.regressed.length}   Fixed: ${d.fixed.length}   Still failing: ${count('stillFailing')}   Still passing: ${count('stillPassing')}`);
  const row = (c: RunDiff['cases'][number]): string =>
    `  ${c.nodeId}  ${quote(c.input)}  ${c.before.passes}/${c.before.attempts} -> ${c.after.passes}/${c.after.attempts}${c.unstable ? '  (unstable: passes only sometimes, may be noise)' : ''}`;
  if (d.regressed.length) {
    lines.push('', 'BROKE (passed before, fails now):');
    d.regressed.forEach((c) => lines.push(row(c)));
  }
  if (d.fixed.length) {
    lines.push('', 'Fixed:');
    d.fixed.forEach((c) => lines.push(row(c)));
  }
  const touched = d.nodes.filter((n) => n.regressed || n.fixed);
  if (touched.length) {
    lines.push('', 'By node (passing before -> after):');
    for (const n of touched) lines.push(`  ${n.id}  ${n.passBefore} -> ${n.passAfter} of ${n.compared}${n.regressed ? `  broke ${n.regressed}` : ''}${n.fixed ? `  fixed ${n.fixed}` : ''}`);
  }
  if (d.onlyInHead.length) lines.push('', `${d.onlyInHead.length} new case(s) not in the base run.`);
  if (d.onlyInBase.length) lines.push(`${d.onlyInBase.length} case(s) of the base run were not run this time.`);
  return lines.join('\n') + '\n';
}

export function quote(s: string, max = 70): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return `"${one.length > max ? `${one.slice(0, max - 1)}…` : one}"`;
}
