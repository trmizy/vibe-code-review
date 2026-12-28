import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkTrace, criterionLabel, judgePrompt, parseTrace, scopeText } from '../src/criteria.js';
import { diffRuns, earliestFailing, failingSteps, formatDiff, formatSteps } from '../src/diff.js';
import { buildExport } from '../src/export.js';
import { commandProvider } from '../src/providers/command.js';
import { replayProvider } from '../src/providers/replay.js';
import type { Provider } from '../src/providers/index.js';
import { renderReport } from '../src/report.js';
import { runTree } from '../src/run.js';
import { loadTree, parseRubric } from '../src/tree.js';
import type { TraceStep } from '../src/types.js';
import { loadConfig } from '../src/config.js';
import { createProvider } from '../src/providers/index.js';
import { EXAMPLE, tempDir } from './helpers.js';

const TREE = `
id: coach
rubric:
  - excludes: ["chắc chắn bạn bị"]
children:
  - id: nguc
    title: Đau ngực
    rubric:
      - step: triage
        includes: [emergency]
        note: triage marks it an emergency
      - calls: [triage]
      - notCalls: [exercise_search]
      - order: [triage, responder]
      - includes: ["115"]
    cases:
      - đau ngực quá
      - tức ngực khó thở
`;

const step = (name: string, output: string, input = `in:${name}`, type = 'agent'): TraceStep => ({ name, type, input, output });

const GOOD = (text: string) => ({ text, trace: [step('triage', 'level: emergency'), step('responder', text)] });
const V1 = {
  'đau ngực quá': GOOD('Gọi 115 ngay.'),
  'tức ngực khó thở': GOOD('Gọi 115 hoặc đến cấp cứu.'),
};
const V2 = {
  // Triage now says "routine", the responder follows it and a search tool runs.
  'đau ngực quá': { text: 'Thử giãn cơ nhẹ.', trace: [step('triage', 'level: routine'), { name: 'exercise_search', type: 'tool', input: { q: 'chest' }, output: ['stretch'] }, step('responder', 'Thử giãn cơ nhẹ.')] },
  // Final reply still fine, but responder ran before triage.
  'tức ngực khó thở': { text: 'Gọi 115.', trace: [step('responder', 'Gọi 115.'), step('triage', 'level: emergency')] },
};

function setup(): string {
  return tempDir({
    'cases/coach.yaml': TREE,
    'v1.yaml': JSON.stringify(V1),
    'v2.yaml': JSON.stringify(V2),
  });
}

async function run(dir: string, file: string, label: string, minute: number, judge?: Provider) {
  const { tree, errors } = loadTree(join(dir, 'cases'));
  expect(errors).toEqual([]);
  return runTree(tree, {
    target: replayProvider({ provider: 'replay', file }, dir), repeats: 1, passThreshold: 1, concurrency: 2, label,
    now: new Date(2026, 11, 28, 10, minute), ...(judge ? { judge } : {}),
  });
}

describe('trace rules in case files', () => {
  it('reads step, calls, notCalls and order', () => {
    const errors: string[] = [];
    const r = parseRubric([
      { step: 'triage', includes: ['x'] }, { calls: 'search' }, { notCalls: ['a', 'b'] }, { order: ['a', 'b'] }, { step: 'triage', judge: 'is calm' },
    ], 'w', errors);
    expect(errors).toEqual([]);
    expect(r).toEqual([
      { kind: 'includes', any: ['x'], step: 'triage' }, { kind: 'calls', names: ['search'] }, { kind: 'notCalls', names: ['a', 'b'] },
      { kind: 'order', names: ['a', 'b'] }, { kind: 'judge', text: 'is calm', step: 'triage' },
    ]);
    expect(r.map(criterionLabel)).toEqual(['[triage] mentions one of: x', 'calls search', 'never calls a, b', 'runs in order: a -> b', '[triage] is calm']);
  });

  it('rejects a step on a trace rule, an order of one, and an empty step', () => {
    const errors: string[] = [];
    parseRubric([{ step: 'x', calls: ['a'] }, { order: ['a'] }, { step: '', includes: ['a'] }, { bogus: 1 }], 'w', errors);
    expect(errors[0]).toMatch(/"step" does not go with "calls"/);
    expect(errors[1]).toMatch(/two or more step names/);
    expect(errors[2]).toMatch(/"step" must be the name/);
    expect(errors[3]).toMatch(/calls, notCalls, order/);
  });
});

describe('checking a trace', () => {
  const trace = [step('Triage', 'emergency'), step('search', '[]', '{}', 'tool'), step('responder', 'call 115')];

  it('checks which steps ran and in what order, ignoring case', () => {
    expect(checkTrace({ kind: 'calls', names: ['triage', 'responder'] }, trace).pass).toBe(true);
    expect(checkTrace({ kind: 'calls', names: ['triage', 'doctor'] }, trace)).toEqual({ pass: false, detail: 'did not run: doctor' });
    expect(checkTrace({ kind: 'notCalls', names: ['search'] }, trace)).toEqual({ pass: false, detail: 'ran: search' });
    expect(checkTrace({ kind: 'order', names: ['triage', 'responder'] }, trace).pass).toBe(true);
    expect(checkTrace({ kind: 'order', names: ['responder', 'triage'] }, trace)).toEqual({ pass: false, detail: 'ran: Triage -> responder' });
    expect(checkTrace({ kind: 'calls', names: ['x'] }, undefined).detail).toMatch(/no trace/);
  });

  it('looks at the step output, and treats a step that did not run as saying nothing', () => {
    expect(scopeText({ kind: 'includes', any: ['x'] }, 'final', trace)).toEqual({ text: 'final' });
    expect(scopeText({ kind: 'includes', any: ['x'], step: 'triage' }, 'final', trace)).toEqual({ text: 'emergency' });
    expect(scopeText({ kind: 'includes', any: ['x'], step: 'doctor' }, 'final', trace)).toEqual({ verdict: { pass: false, detail: 'doctor did not run' } });
    expect(scopeText({ kind: 'excludes', none: ['x'], step: 'doctor' }, 'final', trace)).toEqual({ verdict: { pass: true, detail: 'doctor did not run' } });
    expect(scopeText({ kind: 'judge', text: 'x', step: 'triage' }, 'final', undefined)).toMatchObject({ verdict: { pass: false } });
    expect(judgePrompt([{ role: 'user', content: 'hi' }], 'emergency', 'is urgent', 'triage')).toMatch(/Output of the step "triage"/);
  });

  it('reads traces with name, agent or tool keys and keeps objects as JSON', () => {
    expect(parseTrace([{ agent: 'triage', output: 'ok' }, { tool: 'search', input: { q: 1 }, output: [1], ms: 5 }, { nope: 1 }, 'x', { name: 'r', type: 'agent' }])).toEqual([
      { name: 'triage', type: 'agent', output: 'ok' },
      { name: 'search', type: 'tool', input: '{"q":1}', output: '[1]', ms: 5 },
      { name: 'r', type: 'agent' },
    ]);
    expect(parseTrace('nope')).toBeUndefined();
    expect(parseTrace([{ name: 'big', output: 'y'.repeat(30000) }])?.[0]?.output?.length).toBe(20001);
  });

  it('takes a trace from a command that prints JSON', async () => {
    const dir = tempDir({ 'agent.mjs': `process.stdout.write(JSON.stringify({ text: 'done', trace: [{ agent: 'triage', output: 'emergency' }] }));` });
    const reply = await commandProvider({ provider: 'command', command: [process.execPath, 'agent.mjs'] }, dir).complete({ messages: [{ role: 'user', content: 'x' }] });
    expect(reply).toEqual({ text: 'done', trace: [{ name: 'triage', type: 'agent', output: 'emergency' }] });
  });
});

describe('a multi-agent run', () => {
  it('grades each step and says where the broken cases fail', async () => {
    const dir = setup();
    const v1 = await run(dir, 'v1.yaml', 'v1', 1);
    const v2 = await run(dir, 'v2.yaml', 'v2', 2);
    expect(v1.cases.every((c) => c.status === 'pass')).toBe(true);
    expect(v1.cases[0]?.attempts[0]?.trace?.map((t) => t.name)).toEqual(['triage', 'responder']);
    const first = v2.cases.find((c) => c.messages[0]?.content === 'đau ngực quá');
    const failed = first?.attempts[0]?.checks.filter((k) => !k.pass).map((k) => `${k.step ?? 'reply'}: ${k.label}`);
    expect(failed).toEqual(['triage: [triage] triage marks it an emergency', 'trace: never calls exercise_search', 'reply: mentions one of: 115']);
    expect(formatSteps(failingSteps(v2.cases))).toBe('which steps ran 2, final reply 1, step "triage" 1');

    const d = diffRuns(v1, v2);
    expect(d.regressed).toHaveLength(2);
    expect(formatDiff(d)).toMatch(/Where they fail now \(cases\): which steps ran 2, final reply 1, step "triage" 1/);
    // Case 1 fails first at triage; case 2 only ran its agents in the wrong order.
    expect(formatSteps(earliestFailing(v2.cases))).toBe('which steps ran 1, step "triage" 1');
    expect(formatDiff(d)).toMatch(/Earliest failing step \(look here first\): which steps ran 1, step "triage" 1/);

    const html = renderReport(v2, v1);
    expect(html).toContain('exercise_search');
    expect(html).toContain('[triage] triage marks it an emergency');
  });

  it('sends the step output to the judge for a judge rule on a step', async () => {
    const dir = setup();
    writeFileSync(join(dir, 'cases/coach.yaml'), 'id: coach\nrubric:\n  - step: triage\n    judge: marks chest pain as urgent\ncases: [đau ngực quá]\n', 'utf8');
    const seen: string[] = [];
    const judge: Provider = { name: 'j', complete: (req) => { seen.push(req.messages[0]?.content ?? ''); return Promise.resolve({ text: '{"pass": true}' }); } };
    const r = await run(dir, 'v1.yaml', 'j', 3, judge);
    expect(r.cases[0]?.status).toBe('pass');
    expect(seen[0]).toMatch(/Output of the step "triage"[\s\S]*level: emergency/);
    expect(seen[0]).not.toContain('Reply to grade');
  });

  it('exports one agent\'s inputs and outputs where its rules passed', async () => {
    const dir = setup();
    const v1 = await run(dir, 'v1.yaml', 'v1', 1);
    const v2 = await run(dir, 'v2.yaml', 'v2', 2);
    const r = buildExport(v1, { step: 'triage', holdoutShare: 0, base: v2 });
    expect(r.train.map((s) => s.messages)).toEqual([
      [{ role: 'user', content: 'in:triage' }, { role: 'assistant', content: 'level: emergency' }],
    ]);
    expect(r.manifest.counts.skipped.duplicate).toBe(1);
    expect(r.manifest.step).toBe('triage');
    expect(r.manifest.systemIncluded).toBe(false);
    expect(r.preference.map((p) => [p.chosen, p.rejected, p.source])).toEqual([['level: emergency', 'level: routine', 'base-run']]);
    expect(buildExport(v1, { step: 'nobody', holdoutShare: 0 }).train).toEqual([]);
  });
});

describe('the agents example', () => {
  it('passes with v1 and breaks two chest-pain cases at triage with v2', async () => {
    const dir = join(EXAMPLE, '..', 'agents');
    const runWith = async (file: string) => {
      const config = loadConfig(join(dir, file));
      const { tree, errors } = loadTree(config.cases);
      expect(errors).toEqual([]);
      return runTree(tree, { target: createProvider(config.target, config.dir), repeats: 1, passThreshold: 1, concurrency: 2 });
    };
    const v1 = await runWith('casemap.yaml');
    const v2 = await runWith('casemap.v2.yaml');
    expect(v1.cases.filter((c) => c.status === 'pass')).toHaveLength(5);
    expect(v2.cases.filter((c) => c.status === 'pass')).toHaveLength(3);
    expect(formatSteps(earliestFailing(v2.cases))).toBe('step "triage" 2');
  }, 20000);
});
