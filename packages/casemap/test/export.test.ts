import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffRuns } from '../src/diff.js';
import { buildExport, formatSplit, pickHoldout, readManifest, splitSummary, writeExport } from '../src/export.js';
import { summarize } from '../src/run.js';
import type { Attempt, RunFile } from '../src/types.js';
import { tempDir } from './helpers.js';

const kw = (pass: boolean): Attempt['checks'] => [{ index: 0, kind: 'includes', label: 'mentions: 115', pass }];
const ok = (output: string, extra: Partial<Attempt> = {}): Attempt => ({ output, pass: true, checks: kw(true), ms: 1, ...extra });
const bad = (output: string, extra: Partial<Attempt> = {}): Attempt => ({ output, pass: false, checks: kw(false), ms: 1, ...extra });

function makeRun(id: string, cases: [string, string, Attempt[]][], label?: string): RunFile {
  const run: RunFile = {
    format: 'casemap-run', version: 1, id, createdAt: '2026-12-28T00:00:00Z',
    target: { provider: 'anthropic', model: 'm', systemHash: 'abc', system: 'You are a coach.' },
    repeats: 3, passThreshold: 1,
    nodes: [
      { id: 'r', title: 'Root', parentId: undefined, dims: {}, rubric: [] },
      { id: 'r/a', title: 'A', parentId: 'r', dims: {}, rubric: [] },
      { id: 'r/b', title: 'B', parentId: 'r', dims: {}, rubric: [] },
      { id: 'r/c', title: 'C', parentId: 'r', dims: {}, rubric: [] },
      { id: 's', title: 'S', parentId: undefined, dims: {}, rubric: [] },
      { id: 's/only', title: 'Only child', parentId: 's', dims: {}, rubric: [] },
    ],
    cases: cases.map(([nodeId, input, attempts]) => summarize(`${nodeId}#${input}`, nodeId, [{ role: 'user', content: input }], attempts, 1)),
  };
  if (label) run.label = label;
  return run;
}

const RUN = makeRun('20261228-100000-v1', [
  ['r/a', 'a1', [ok('call 115'), ok('call 115'), ok('please call 115 now')]],
  ['r/a', 'a2', [ok('go to 115'), bad('rest a bit'), { output: '', pass: false, checks: [], error: '429', ms: 1 }]],
  ['r/b', 'b1', [ok('115 now'), ok('fallback says 115', { fallback: true, servedBy: 'other' })]],
  ['r/c', 'c1', [bad('drink water'), bad('drink water'), { output: '', pass: false, checks: kw(false), refusal: true, ms: 1 }]],
  ['s/only', 'o1', [ok('115 please')]],
  ['s/only', 'o2', [{ output: 'no criteria here', pass: true, checks: [], ms: 1 }]],
]);

describe('export', () => {
  it('turns passing answers into samples and leaves out errors, refusals, fallbacks, duplicates and unchecked answers', () => {
    const r = buildExport(RUN, { holdoutShare: 0 });
    expect(r.train.map((s) => `${s.caseId}:${s.answer}`)).toEqual(['r/a#a1:call 115', 'r/a#a2:go to 115', 'r/b#b1:115 now', 's/only#o1:115 please']);
    expect(r.train[0]?.messages).toEqual([
      { role: 'system', content: 'You are a coach.' },
      { role: 'user', content: 'a1' },
      { role: 'assistant', content: 'call 115' },
    ]);
    expect(r.manifest.counts.skipped).toEqual({ error: 1, refusal: 1, fallback: 1, unchecked: 1, duplicate: 1, capped: 1 });
    expect(r.manifest.leaves['r/c']).toMatchObject({ split: 'nodata', samples: 0 });
    expect(r.manifest.counts.keywordOnly).toBe(4);
    expect(r.manifest.holdout).toEqual({ mode: 'none', nodes: [] });
  });

  it('pairs a passing and a failing answer to the same case, also from a base run', () => {
    const base = makeRun('20261227-v0', [['r/b', 'b1', [bad('just stretch')]]]);
    const r = buildExport(RUN, { holdoutShare: 0, base });
    expect(r.preference.map((p) => [p.caseId, p.chosen, p.rejected, p.source])).toEqual([
      ['r/a#a2', 'go to 115', 'rest a bit', 'same-run'],
      ['r/b#b1', '115 now', 'just stretch', 'base-run'],
    ]);
    expect(r.preference[0]?.missed).toEqual(['mentions: 115']);
    expect(r.preference[0]?.messages.at(-1)).toEqual({ role: 'user', content: 'a2' });
    expect(r.manifest.base).toBe('20261227-v0');
  });

  it('holds out whole leaves given by id, and writes no pairs for them', () => {
    const r = buildExport(RUN, { holdout: ['r/a'] });
    expect(r.manifest.holdout).toEqual({ mode: 'explicit', nodes: ['r/a'] });
    expect(r.heldout.map((s) => s.caseId)).toEqual(['r/a#a1', 'r/a#a2']);
    expect(r.train.some((s) => s.nodeId === 'r/a')).toBe(false);
    expect(r.preference.some((p) => p.nodeId === 'r/a')).toBe(false);
    expect(buildExport(RUN, { holdout: ['r'] }).manifest.holdout.nodes).toEqual(['r/a', 'r/b', 'r/c']);
    expect(() => buildExport(RUN, { holdout: ['nope'] })).toThrow(/no node "nope"/);
  });

  it('picks held-out leaves that keep a sibling in training, the same way every time', () => {
    const parent = (id: string): string => id.split('/').slice(0, -1).join('/');
    const leaves = ['p/1', 'p/2', 'p/3', 'p/4', 'q/1', 'q/2', 'lonely/1'];
    const a = pickHoldout(leaves, parent, 0.5, 'seed');
    expect(a).toEqual(pickHoldout(leaves, parent, 0.5, 'seed'));
    expect(a).not.toContain('lonely/1');
    expect(a.filter((x) => x.startsWith('q/')).length).toBeLessThanOrEqual(1);
    expect(a.filter((x) => x.startsWith('p/')).length).toBeLessThanOrEqual(3);
    expect(pickHoldout(['x/1', 'x/2'], parent, 0.01, 's')).toHaveLength(1);
    const auto = buildExport(RUN);
    expect(auto.manifest.holdout.mode).toBe('auto');
    expect(auto.manifest.holdout.nodes).toHaveLength(1);
    expect(auto.manifest.holdout.nodes[0]).toMatch(/^r\/[ab]$/);
  });

  it('caps samples per leaf and keeps several answers per case when asked', () => {
    expect(buildExport(RUN, { holdoutShare: 0, perCase: 3 }).train.filter((s) => s.caseId === 'r/a#a1')).toHaveLength(2);
    const capped = buildExport(RUN, { holdoutShare: 0, perCase: 3, maxPerLeaf: 1 });
    expect(capped.train.filter((s) => s.nodeId === 'r/a')).toHaveLength(1);
    expect(buildExport(RUN, { holdoutShare: 0, includeFallback: true, perCase: 3 }).train.some((s) => s.servedBy === 'other')).toBe(true);
    expect(buildExport(RUN, { holdoutShare: 0, system: false }).train[0]?.messages[0]?.role).toBe('user');
  });

  it('writes trainer-ready files with line-by-line metadata, in OpenAI or TRL form', () => {
    const base = makeRun('20261227-v0', [['r/b', 'b1', [bad('just stretch')]]]);
    const dir = join(tempDir({}), 'out');
    writeExport(dir, buildExport(RUN, { holdout: ['r/a'], base }), 'trl');
    const lines = (f: string): unknown[] => readFileSync(join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    expect(lines('train.jsonl')[0]).toEqual({ messages: [{ role: 'system', content: 'You are a coach.' }, { role: 'user', content: 'b1' }, { role: 'assistant', content: '115 now' }] });
    expect(lines('train.meta.jsonl')[0]).toEqual({ caseId: 'r/b#b1', nodeId: 'r/b', checkedBy: ['includes'] });
    expect(lines('heldout.jsonl')).toHaveLength(2);
    expect(lines('preference.jsonl')[0]).toEqual({
      prompt: [{ role: 'system', content: 'You are a coach.' }, { role: 'user', content: 'b1' }],
      chosen: [{ role: 'assistant', content: '115 now' }], rejected: [{ role: 'assistant', content: 'just stretch' }],
    });
    expect(readManifest(dir).holdout.nodes).toEqual(['r/a']);
    expect(() => writeExport(dir, buildExport(RUN))).toThrow(/already holds an export/);

    const dir2 = join(tempDir({}), 'out');
    writeExport(dir2, buildExport(RUN, { holdoutShare: 0, base }));
    const openai = JSON.parse(readFileSync(join(dir2, 'preference.jsonl'), 'utf8').split('\n')[0] ?? '') as Record<string, unknown>;
    expect(Object.keys(openai)).toEqual(['input', 'preferred_output', 'non_preferred_output']);
  });

  it('tells trained, held-out and untrained leaves apart when comparing with a run of the trained model', () => {
    const exp = buildExport(RUN, { holdout: ['r/b'] });
    const trained = makeRun('20261229-trained', [
      ['r/a', 'a1', [ok('call 115')]],
      ['r/a', 'a2', [ok('call 115')]],
      ['r/b', 'b1', [bad('rest')]],
      ['r/c', 'c1', [ok('call 115')]],
      ['s/only', 'o1', [bad('rest')]],
      ['s/new', 'n1', [ok('call 115')]],
    ], 'trained');
    const rows = splitSummary(diffRuns(RUN, trained).cases, exp.manifest);
    expect(rows).toEqual([
      { split: 'train', leaves: 2, compared: 3, passBefore: 2, passAfter: 2, regressed: 1, fixed: 1 },
      { split: 'heldout', leaves: 1, compared: 1, passBefore: 1, passAfter: 0, regressed: 1, fixed: 0 },
      { split: 'nodata', leaves: 1, compared: 1, passBefore: 0, passAfter: 1, regressed: 0, fixed: 1 },
    ]);
    const text = formatSplit(rows, exp.manifest);
    expect(text).toMatch(/Held out\s+1\/1 -> 0\/1/);
    expect(text).toMatch(/2 case\(s\) broke/);
  });

  it('says when trained leaves improved but held-out leaves did not', () => {
    const manifest = buildExport(RUN, { holdout: ['r/b'] }).manifest;
    const row = (split: 'train' | 'heldout', passBefore: number, passAfter: number) => ({ split, leaves: 1, compared: 4, passBefore, passAfter, regressed: 0, fixed: passAfter - passBefore });
    expect(formatSplit([row('train', 1, 4), row('heldout', 1, 1)], manifest)).toMatch(/learned the cases, not the rule/);
    expect(formatSplit([row('train', 1, 4), row('heldout', 1, 3)], manifest)).toMatch(/carried over/);
  });
});
