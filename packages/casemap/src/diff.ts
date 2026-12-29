import { chanceOf, formatChance, unlikelyChance } from './stats.js';
import type { CaseResult, RunFile, RunNode } from './types.js';

/** "notCompared": the case errored in one of the runs, so nothing can be said about it. */
export type Change = 'regressed' | 'fixed' | 'stillFailing' | 'stillPassing' | 'notCompared';

export interface CaseChange {
  id: string;
  nodeId: string;
  input: string;
  change: Change;
  /** Attempts that got a reply, and how many of them passed. */
  before: { passes: number; attempts: number; errors: number };
  after: { passes: number; attempts: number; errors: number };
  /** Some attempts passed and some failed in one of the runs: the change may be noise. */
  unstable: boolean;
  /**
   * For broke and fixed cases: how likely a change this big is by chance alone (see stats.ts),
   * for the case itself and for all compared cases of its node pooled (they are ways to say the same thing).
   */
  chance?: { case: number; node: number };
  /** Broke or fixed, but neither the case nor its node changed more than chance would explain. */
  maybeNoise?: boolean;
  /** The criteria of the case's node or of a node above it differ between the two runs. */
  rulesChanged?: boolean;
}

export interface NodeChange {
  id: string;
  title: string;
  regressed: number;
  fixed: number;
  /** Cases compared in this node and below (errored cases excluded). */
  compared: number;
  passBefore: number;
  passAfter: number;
  /** Attempts in this node and below, pooled over the compared cases. */
  attempts: { passesBefore: number; before: number; passesAfter: number; after: number };
  /**
   * When cases broke and none was fixed: how likely the drop in pooled attempts is by chance alone.
   * Left out when both happened below the node, since the two would cancel out in the pool.
   */
  chance?: number;
  /** Its criteria, or those of a node above it, differ between the two runs. */
  rulesChanged?: boolean;
}

export interface RunDiff {
  base: string;
  head: string;
  /** casemap sent the system prompt in at least one run, so it can compare prompts. */
  promptTracked: boolean;
  /** Only meaningful when promptTracked. */
  systemChanged: boolean;
  /** Both runs hashed the harness files (target.fingerprint). */
  harnessTracked: boolean;
  harnessChanged: boolean;
  /** casemap saw neither a system prompt nor harness files: it cannot tell whether anything changed. */
  changeUnknown: boolean;
  modelChanged: boolean;
  /** Fewest attempts per case in the two runs; below 3, broke and fixed may be noise. */
  minRepeats: number;
  cases: CaseChange[];
  regressed: CaseChange[];
  /** Broke cases that are unlikely to be the model varying (not maybeNoise). */
  surelyRegressed: CaseChange[];
  fixed: CaseChange[];
  /** Cases that errored in either run. */
  notCompared: CaseChange[];
  /** Ids only in the base run (removed or skipped with --only). */
  onlyInBase: string[];
  /** Ids only in the head run (new cases). */
  onlyInHead: string[];
  /** Nodes (in both runs) whose own criteria differ: a case under them can change because the rules did. */
  rulesChangedNodes: string[];
  /** Every node with at least one compared case below it, regressions first. */
  nodes: NodeChange[];
  /** Where the broken cases fail now: final reply, a step, or which steps ran. */
  brokeAt: StepCount[];
  /** The earliest failing place in each broken case's trace. */
  brokeFirstAt: StepCount[];
}

export interface StepCount {
  /** "" for the final reply, "trace" for calls/notCalls/order, else the step name. */
  step: string;
  /** Cases with at least one failing check there. */
  cases: number;
}

/**
 * Counts, per place (final reply, each step, the trace), how many of the given cases have a failing
 * check there in some attempt. Tells which agent or tool to look at first.
 */
export function failingSteps(cases: CaseResult[]): StepCount[] {
  const acc = new Map<string, number>();
  for (const c of cases) {
    const places = new Set<string>();
    for (const a of c.attempts) if (!a.error) for (const k of a.checks) if (!k.pass) places.add(k.step ?? '');
    for (const p of places) acc.set(p, (acc.get(p) ?? 0) + 1);
  }
  return [...acc.entries()].map(([step, n]) => ({ step, cases: n })).sort((a, b) => b.cases - a.cases || a.step.localeCompare(b.step));
}

/**
 * For each case, the earliest place in its trace where a rule failed: a step with a failing
 * `step:` rule, else the final reply, else "trace" when only calls/notCalls/order failed.
 * Agents later in the chain often fail because an earlier one did, so this is where to look first.
 */
export function earliestFailing(cases: CaseResult[]): StepCount[] {
  const acc = new Map<string, number>();
  for (const c of cases) {
    const a = c.attempts.find((x) => !x.error && !x.pass);
    if (!a) continue;
    const failed = a.checks.filter((k) => !k.pass);
    const named = failed.filter((k) => k.step && k.step !== 'trace').map((k) => k.step as string);
    const pos = (name: string): number => {
      const i = (a.trace ?? []).findIndex((t) => t.name.trim().toLowerCase() === name.trim().toLowerCase());
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const first = named.sort((x, y) => pos(x) - pos(y))[0] ?? (failed.some((k) => k.step === undefined) ? '' : 'trace');
    acc.set(first, (acc.get(first) ?? 0) + 1);
  }
  return [...acc.entries()].map(([step, n]) => ({ step, cases: n })).sort((a, b) => b.cases - a.cases || a.step.localeCompare(b.step));
}

export function formatSteps(counts: StepCount[]): string {
  return counts.map((c) => `${c.step === '' ? 'final reply' : c.step === 'trace' ? 'which steps ran' : `step "${c.step}"`} ${c.cases}`).join(', ');
}

export function diffRuns(base: RunFile, head: RunFile): RunDiff {
  const baseById = new Map(base.cases.map((c) => [c.id, c]));
  const headIds = new Set(head.cases.map((c) => c.id));
  const cases: CaseChange[] = [];
  for (const h of head.cases) {
    const b = baseById.get(h.id);
    if (!b) continue;
    let change: Change;
    if (b.status === 'error' || h.status === 'error') change = 'notCompared';
    else if (b.status === 'pass') change = h.status === 'pass' ? 'stillPassing' : 'regressed';
    else change = h.status === 'pass' ? 'fixed' : 'stillFailing';
    cases.push({
      id: h.id,
      nodeId: h.nodeId,
      input: lastUser(h),
      change,
      before: counts(b),
      after: counts(h),
      unstable: isUnstable(b) || isUnstable(h),
    });
  }
  const nodes = nodeChanges(cases, head.nodes);
  addChances(cases, nodes);
  // A case can break because a rule was added or changed, with the same replies: that is no chance.
  const rulesChangedNodes = changedRules(base.nodes, head.nodes);
  if (rulesChangedNodes.length) {
    const changed = new Set(rulesChangedNodes);
    const affected = (id: string): boolean => id.split('/').some((_, i, parts) => changed.has(parts.slice(0, i + 1).join('/')));
    for (const c of cases) {
      if (!affected(c.nodeId)) continue;
      c.rulesChanged = true;
      delete c.maybeNoise;
    }
    for (const n of nodes) {
      if (!affected(n.id)) continue;
      n.rulesChanged = true;
      delete n.chance;
    }
  }
  const harnessTracked = Boolean(base.target.harnessHash && head.target.harnessHash);
  const promptTracked = base.target.system !== undefined || head.target.system !== undefined;
  return {
    base: base.id,
    head: head.id,
    promptTracked,
    systemChanged: promptTracked && base.target.systemHash !== head.target.systemHash,
    harnessTracked,
    harnessChanged: harnessTracked && base.target.harnessHash !== head.target.harnessHash,
    changeUnknown: !promptTracked && !harnessTracked,
    modelChanged: base.target.provider !== head.target.provider || base.target.model !== head.target.model,
    minRepeats: Math.min(base.repeats, head.repeats),
    cases,
    regressed: cases.filter((c) => c.change === 'regressed'),
    surelyRegressed: cases.filter((c) => c.change === 'regressed' && !c.maybeNoise),
    fixed: cases.filter((c) => c.change === 'fixed'),
    notCompared: cases.filter((c) => c.change === 'notCompared'),
    onlyInBase: base.cases.filter((c) => !headIds.has(c.id)).map((c) => c.id),
    onlyInHead: head.cases.filter((c) => !baseById.has(c.id)).map((c) => c.id),
    rulesChangedNodes,
    nodes,
    brokeAt: failingSteps(head.cases.filter((c) => cases.some((x) => x.id === c.id && x.change === 'regressed'))),
    brokeFirstAt: earliestFailing(head.cases.filter((c) => cases.some((x) => x.id === c.id && x.change === 'regressed'))),
  };
}

/** Ids of nodes present in both runs whose own criteria differ. */
function changedRules(base: RunFile['nodes'], head: RunFile['nodes']): string[] {
  const before = new Map(base.map((n) => [n.id, JSON.stringify(n.rubric)]));
  return head.filter((n) => before.has(n.id) && before.get(n.id) !== JSON.stringify(n.rubric)).map((n) => n.id);
}

function counts(c: CaseResult): CaseChange['before'] {
  const errors = c.errors ?? 0;
  return { passes: c.passes, attempts: c.attempts.length - errors, errors };
}

function isUnstable(c: CaseResult): boolean {
  const replied = c.attempts.length - (c.errors ?? 0);
  return c.passes > 0 && c.passes < replied;
}

function lastUser(c: CaseResult): string {
  return [...c.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
}

function nodeChanges(cases: CaseChange[], nodes: RunNode[]): NodeChange[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const acc = new Map<string, NodeChange>();
  for (const c of cases) {
    if (c.change === 'notCompared') continue;
    // Count the case in its node and every ancestor, so a parent shows what happened below it.
    for (let id: string | undefined = c.nodeId; id; id = byId.get(id)?.parentId ?? parentOf(id)) {
      let n = acc.get(id);
      if (!n) {
        n = { id, title: byId.get(id)?.title ?? id, regressed: 0, fixed: 0, compared: 0, passBefore: 0, passAfter: 0, attempts: { passesBefore: 0, before: 0, passesAfter: 0, after: 0 } };
        acc.set(id, n);
      }
      n.compared++;
      n.attempts.passesBefore += c.before.passes;
      n.attempts.before += c.before.attempts;
      n.attempts.passesAfter += c.after.passes;
      n.attempts.after += c.after.attempts;
      if (c.change === 'regressed') n.regressed++;
      if (c.change === 'fixed') n.fixed++;
      if (c.change === 'stillPassing' || c.change === 'regressed') n.passBefore++;
      if (c.change === 'stillPassing' || c.change === 'fixed') n.passAfter++;
    }
  }
  return [...acc.values()].sort((a, b) => b.regressed - a.regressed || b.fixed - a.fixed || (a.id < b.id ? -1 : 1));
}

/**
 * Chance figures for broke and fixed cases, and for nodes where something broke. A case is "maybe
 * noise" when neither it nor its own node (the other ways to say the same thing, pooled) moved more
 * than chance would explain. Pooling helps with few attempts: five cases of one leaf each going
 * 1/1 -> 0/1 say little alone, and a lot together.
 */
function addChances(cases: CaseChange[], nodes: NodeChange[]): void {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) {
    if (n.regressed && !n.fixed) n.chance = chanceOf('worse', n.attempts.passesBefore, n.attempts.before, n.attempts.passesAfter, n.attempts.after);
  }
  for (const c of cases) {
    if (c.change !== 'regressed' && c.change !== 'fixed') continue;
    const dir = c.change === 'regressed' ? 'worse' : 'better';
    const own = chanceOf(dir, c.before.passes, c.before.attempts, c.after.passes, c.after.attempts);
    const n = byId.get(c.nodeId);
    const node = n ? chanceOf(dir, n.attempts.passesBefore, n.attempts.before, n.attempts.passesAfter, n.attempts.after) : own;
    c.chance = { case: own, node };
    c.maybeNoise = !unlikelyChance(own) && !unlikelyChance(node);
  }
}

function parentOf(id: string): string | undefined {
  const i = id.lastIndexOf('/');
  return i > 0 ? id.slice(0, i) : undefined;
}

/** Text shown by `casemap diff`. */
export function formatDiff(d: RunDiff): string {
  const lines: string[] = [];
  lines.push(`Base ${d.base}  ->  head ${d.head}`);
  const what: string[] = [];
  if (d.promptTracked) what.push(d.systemChanged ? 'Prompt changed' : 'Same prompt');
  if (d.harnessTracked) what.push(d.harnessChanged ? 'harness code changed' : 'same harness code');
  what.push(d.modelChanged ? 'model changed' : 'same model');
  if (d.rulesChangedNodes.length) what.push('criteria changed');
  lines.push(`${what.join(', ').replace(/^./, (c) => c.toUpperCase())}.`);
  if (d.rulesChangedNodes.length) {
    const ids = d.rulesChangedNodes;
    lines.push(`Criteria changed in ${ids.length} node(s): ${ids.slice(0, 6).join(', ')}${ids.length > 6 ? ', ...' : ''}. Cases under them can break or be fixed because the rules changed, not the system (marked "rules changed").`);
  }
  if (d.changeUnknown) {
    lines.push('casemap cannot see the prompt or the harness code of this target; add target.fingerprint to the config to track them.');
  }
  if (d.minRepeats < 3 && [...d.regressed, ...d.fixed].some((c) => c.maybeNoise)) {
    lines.push(`Warning: cases ran only ${d.minRepeats} time(s) each, so "broke" and "fixed" may be the model varying, not a real change. Set repeats: 3 or more before trusting them.`);
  }
  const count = (k: string): number => d.cases.filter((c) => c.change === k).length;
  lines.push(`Broke: ${d.regressed.length}   Fixed: ${d.fixed.length}   Still failing: ${count('stillFailing')}   Still passing: ${count('stillPassing')}${d.notCompared.length ? `   Not compared (errors): ${d.notCompared.length}` : ''}`);
  const noisy = d.regressed.length - d.surelyRegressed.length;
  if (noisy) {
    lines.push(`Of the ${d.regressed.length} broke, ${d.surelyRegressed.length} are unlikely to be chance; ${noisy} may be noise (the model answering differently, not your change). Raise repeats to tell.`);
  }
  const why = (c: CaseChange): string => {
    if (c.rulesChanged && (c.change === 'regressed' || c.change === 'fixed')) return '  (rules changed)';
    if (c.maybeNoise && c.chance) return `  (may be noise: a change like this happens by chance ${formatChance(Math.min(c.chance.case, c.chance.node))} of the time)`;
    if (!c.unstable) return '';
    return c.chance && !unlikelyChance(c.chance.case)
      ? '  (unstable: passes only sometimes, may be noise on its own; with the other cases of its node, unlikely to be chance)'
      : '  (unstable: passes only sometimes, may be noise)';
  };
  const row = (c: CaseChange): string =>
    `  ${c.nodeId}  ${quote(c.input)}  ${c.before.passes}/${c.before.attempts} -> ${c.after.passes}/${c.after.attempts}${why(c)}`;
  if (d.regressed.length) {
    lines.push('', 'BROKE (passed before, fails now):');
    // Unlikely-to-be-chance first: those are the ones to look at.
    [...d.regressed].sort((a, b) => Number(Boolean(a.maybeNoise)) - Number(Boolean(b.maybeNoise))).forEach((c) => lines.push(row(c)));
    if (d.brokeAt.some((b) => b.step !== '')) {
      lines.push(`  Where they fail now (cases): ${formatSteps(d.brokeAt)}`);
      lines.push(`  Earliest failing step (look here first): ${formatSteps(d.brokeFirstAt)}`);
    }
  }
  if (d.fixed.length) {
    lines.push('', 'Fixed:');
    d.fixed.forEach((c) => lines.push(row(c)));
  }
  if (d.notCompared.length) {
    lines.push('', 'Not compared (no reply in one of the runs; fix the error and run again):');
    d.notCompared.forEach((c) => lines.push(`  ${c.nodeId}  ${quote(c.input)}  errors ${c.before.errors} -> ${c.after.errors}`));
  }
  const touched = d.nodes.filter((n) => n.regressed || n.fixed);
  if (touched.length) {
    lines.push('', 'By node (passing before -> after):');
    for (const n of touched) {
      const chance = n.rulesChanged && n.regressed + n.fixed > 0 ? '  (rules changed)' : n.chance === undefined ? '' : unlikelyChance(n.chance) ? '  (unlikely to be chance)' : `  (may be noise, chance ${formatChance(n.chance)})`;
      lines.push(`  ${n.id}  ${n.passBefore} -> ${n.passAfter} of ${n.compared}${n.regressed ? `  broke ${n.regressed}` : ''}${n.fixed ? `  fixed ${n.fixed}` : ''}${chance}`);
    }
  }
  if (d.onlyInHead.length) lines.push('', `${d.onlyInHead.length} new case(s) not in the base run.`);
  if (d.onlyInBase.length) lines.push(`${d.onlyInBase.length} case(s) of the base run were not run this time.`);
  return lines.join('\n') + '\n';
}

export function quote(s: string, max = 70): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return `"${one.length > max ? `${one.slice(0, max - 1)}…` : one}"`;
}
