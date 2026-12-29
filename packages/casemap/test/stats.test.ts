import { describe, expect, it } from 'vitest';
import { diffRuns, formatDiff } from '../src/diff.js';
import { summarize } from '../src/run.js';
import { chanceOf, formatChance, unlikelyChance } from '../src/stats.js';
import type { Attempt, CaseResult, RunFile, RunNode } from '../src/types.js';

describe('chance of a change', () => {
  it('matches Fisher exact test values', () => {
    expect(chanceOf('worse', 3, 3, 0, 3)).toBeCloseTo(0.05, 10);
    expect(chanceOf('worse', 3, 3, 1, 3)).toBeCloseTo(0.2, 10);
    expect(chanceOf('worse', 1, 1, 0, 1)).toBeCloseTo(0.5, 10);
    expect(chanceOf('worse', 5, 5, 0, 5)).toBeCloseTo(1 / 252, 10);
    expect(chanceOf('better', 0, 3, 3, 3)).toBeCloseTo(0.05, 10);
    expect(chanceOf('worse', 2, 3, 2, 3)).toBeCloseTo(0.8, 10);
    expect(chanceOf('worse', 3, 3, 0, 0)).toBe(1);
    const big = chanceOf('worse', 500, 500, 0, 500);
    expect(Number.isFinite(big) && big >= 0 && big < 1e-100).toBe(true);
  });

  it('reads as a percentage and treats rounding fairly', () => {
    expect(formatChance(0.05)).toBe('5%');
    expect(formatChance(0.2)).toBe('20%');
    expect(formatChance(1 / 252)).toBe('0.4%');
    expect(formatChance(0.00001)).toBe('<0.1%');
    expect(unlikelyChance(chanceOf('worse', 3, 3, 0, 3))).toBe(true);
    expect(unlikelyChance(0.2)).toBe(false);
  });
});

const attempt = (pass: boolean): Attempt => ({ output: pass ? 'ok' : 'bad', pass, checks: [], ms: 1 });
const result = (id: string, nodeId: string, passes: number, of: number): CaseResult =>
  summarize(id, nodeId, [{ role: 'user', content: id }], Array.from({ length: of }, (_, i) => attempt(i < passes)), 1);
const NODES: RunNode[] = ['a', 'b', 'c'].map((id) => ({ id, title: id, parentId: undefined, dims: {}, rubric: [] }));
const run = (id: string, repeats: number, cases: CaseResult[]): RunFile => ({
  format: 'casemap-run', version: 1, id, createdAt: '2026-12-29T00:00:00.000Z', target: { provider: 'fake', systemHash: 'x' },
  repeats, passThreshold: 1, nodes: NODES, cases,
});

describe('diff: broke or noise', () => {
  // a: five ways to say one thing, each tried once, all broke: little alone, a lot together.
  // b: one case, 3/3 -> 1/3: could be the model varying.  c: one case, 3/3 -> 0/3.
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
  const base = run('base', 1, [...ids.map((i) => result(i, 'a', 1, 1)), result('b1', 'b', 3, 3), result('c1', 'c', 3, 3)]);
  const head = run('head', 1, [...ids.map((i) => result(i, 'a', 0, 1)), result('b1', 'b', 1, 3), result('c1', 'c', 0, 3)]);

  it('pools the cases of a node and says which broke cases may be noise', () => {
    const d = diffRuns(base, head);
    expect(d.regressed).toHaveLength(7);
    expect(d.surelyRegressed.map((c) => c.id)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'c1']);
    const a1 = d.regressed.find((c) => c.id === 'a1');
    expect(a1?.chance?.case).toBeCloseTo(0.5, 10);
    expect(a1?.chance?.node).toBeCloseTo(1 / 252, 10);
    expect(a1?.maybeNoise).toBe(false);
    expect(d.regressed.find((c) => c.id === 'b1')).toMatchObject({ maybeNoise: true });
    expect(d.nodes.find((n) => n.id === 'a')?.attempts).toEqual({ passesBefore: 5, before: 5, passesAfter: 0, after: 5 });
    expect(d.nodes.find((n) => n.id === 'b')?.chance).toBeCloseTo(0.2, 10);
  });

  it('shows it in the text, surer cases first', () => {
    const text = formatDiff(diffRuns(base, head));
    expect(text).toContain('Broke: 7   Fixed: 0');
    expect(text).toContain('Of the 7 broke, 6 are unlikely to be chance; 1 may be noise');
    expect(text).toContain('b  "b1"  3/3 -> 1/3  (may be noise: a change like this happens by chance 20% of the time)');
    const rows = text.split('\n').filter((l) => /^ {2}[abc] {2}"/.test(l));
    expect(rows.at(-1)).toMatch(/^ {2}b {2}"b1"/);
    expect(text).toContain('Warning: cases ran only 1 time(s)');
    // When every change is clear even pooled, the warning about few attempts is not shown.
    const sure = formatDiff(diffRuns(run('x', 1, ids.map((i) => result(i, 'a', 1, 1))), run('y', 1, ids.map((i) => result(i, 'a', 0, 1)))));
    expect(sure).not.toContain('Warning');
    expect(text).toContain('a  5 -> 0 of 5  broke 5  (unlikely to be chance)');
    expect(text).toContain('b  1 -> 0 of 1  broke 1  (may be noise, chance 20%)');
  });

  it('gives no pooled chance to a node where cases both broke and were fixed', () => {
    const nodes: RunNode[] = [
      { id: 'p', title: 'p', parentId: undefined, dims: {}, rubric: [] },
      { id: 'p/x', title: 'x', parentId: 'p', dims: {}, rubric: [] },
      { id: 'p/y', title: 'y', parentId: 'p', dims: {}, rubric: [] },
    ];
    const before = { ...run('b', 3, [result('x1', 'p/x', 3, 3), result('y1', 'p/y', 0, 3)]), nodes };
    const after = { ...run('h', 3, [result('x1', 'p/x', 0, 3), result('y1', 'p/y', 3, 3)]), nodes };
    const d = diffRuns(before, after);
    expect(d.nodes.find((n) => n.id === 'p')).toMatchObject({ regressed: 1, fixed: 1 });
    expect(d.nodes.find((n) => n.id === 'p')?.chance).toBeUndefined();
    expect(d.nodes.find((n) => n.id === 'p/x')?.chance).toBeCloseTo(0.05, 10);
    expect(formatDiff(d)).toMatch(/\n {2}p {2}1 -> 1 of 2 {2}broke 1 {2}fixed 1\n/);
  });

  it('marks fixed cases the same way', () => {
    const d = diffRuns(head, base);
    expect(d.fixed).toHaveLength(7);
    expect(d.fixed.filter((c) => c.maybeNoise).map((c) => c.id)).toEqual(['b1']);
  });
});
