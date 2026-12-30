import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, readSystem, UserError } from '../src/config.js';
import { hashPaths } from '../src/fingerprint.js';
import { diffRuns, formatDiff } from '../src/diff.js';
import { createProvider, type Provider } from '../src/providers/index.js';
import { renderReport, buildReportData, scriptJson, squarify } from '../src/report.js';
import { planRun, runTree, systemHash } from '../src/run.js';
import { listRuns, readRun, resolveRun, saveRun } from '../src/store.js';
import { loadTree } from '../src/tree.js';
import type { RunFile } from '../src/types.js';
import { EXAMPLE, tempDir } from './helpers.js';

async function runExample(configFile: string, label: string, minute: number): Promise<RunFile> {
  const config = loadConfig(join(EXAMPLE, configFile));
  const { tree } = loadTree(config.cases);
  const system = readSystem(config, config.target);
  return runTree(tree, {
    target: createProvider(config.target, config.dir),
    repeats: config.repeats,
    passThreshold: config.passThreshold,
    concurrency: config.concurrency,
    label,
    now: new Date(2026, 11, 25, 10, minute, 0),
    ...(system !== undefined ? { system } : {}),
  });
}

describe('the health example (chest pain fixed, leg pain broken)', () => {
  it('v1 fails the three chest-pain cases at rest', async () => {
    const v1 = await runExample('casemap.yaml', 'v1', 0);
    expect(v1.id).toBe('20261225-100000-v1');
    const failing = v1.cases.filter((c) => c.status === 'fail').map((c) => c.nodeId);
    expect(failing).toEqual(['dau/nguc/nghi', 'dau/nguc/nghi', 'dau/nguc/nghi']);
    expect(v1.cases.every((c) => c.attempts.length === 3)).toBe(true);
    expect(v1.target.systemHash).toBe(systemHash(v1.target.system));
  });

  it('diff catches the leg-pain regression the prompt change caused', async () => {
    const v1 = await runExample('casemap.yaml', 'v1', 0);
    const v2 = await runExample('casemap.v2.yaml', 'v2', 1);
    const d = diffRuns(v1, v2);
    expect(d.systemChanged).toBe(true);
    expect(d.modelChanged).toBe(false);
    expect(d.fixed.map((c) => c.nodeId)).toEqual(['dau/nguc/nghi', 'dau/nguc/nghi', 'dau/nguc/nghi']);
    expect(d.regressed.map((c) => c.nodeId)).toEqual(['dau/chan/sau-tap-chan', 'dau/chan/sau-tap-chan', 'dau/chan/sau-tap-chan']);
    const leg = d.regressed.find((c) => c.input.startsWith('mới leg day'));
    expect(leg).toMatchObject({ before: { passes: 3, attempts: 3 }, after: { passes: 1, attempts: 3 }, unstable: true });
    const node = d.nodes.find((n) => n.id === 'dau/chan');
    expect(node).toMatchObject({ regressed: 3, fixed: 0, compared: 4, passBefore: 4, passAfter: 1 });
    expect(d.nodes[0]?.regressed).toBeGreaterThan(0);
    const text = formatDiff(d);
    expect(text).toContain('Broke: 3   Fixed: 3');
    expect(text).toContain('Prompt changed, same model.');
    expect(text).toContain('may be noise');
  });

  it('records which criterion failed and why', async () => {
    const v2 = await runExample('casemap.v2.yaml', 'v2', 1);
    const c = v2.cases.find((x) => x.messages[0]?.content === 'dau chan sau khi tap squat');
    const failed = c?.attempts[0]?.checks.filter((k) => !k.pass);
    expect(failed?.map((k) => k.label)).toEqual(['Hướng dẫn nghỉ ngơi, giãn cơ', 'Không đẩy lên cấp cứu khi không có dấu hiệu nguy hiểm']);
    expect(failed?.[1]?.detail).toBe('says "gọi 115"');
  });

  it('report: self-contained page with the regression flagged on the map', async () => {
    const v1 = await runExample('casemap.yaml', 'v1', 0);
    const v2 = await runExample('casemap.v2.yaml', 'v2', 1);
    const data = buildReportData(v2, v1);
    const leg = data.boxes.find((b) => b.id === 'dau/chan/sau-tap-chan');
    expect(leg).toMatchObject({ status: 'fail', regressed: 3, total: 3, passing: 0, leaf: true });
    expect(data.boxes.find((b) => b.id === 'dau/bung')?.status).toBe('empty');
    expect(data.totals.emptyLeaves).toEqual(['dau/nguc/sau-tap-nguc', 'dau/bung']);
    for (const b of data.boxes) {
      expect(b.x).toBeGreaterThanOrEqual(-1e-6);
      expect(b.x + b.w).toBeLessThanOrEqual(100 + 1e-6);
      expect(b.y + b.h).toBeLessThanOrEqual(100 + 1e-6);
    }
    const html = renderReport(v2, v1);
    expect(html).toMatch(/Content-Security-Policy" content="default-src 'none'; style-src 'nonce-[^']+'; script-src 'nonce-[^']+'"/);
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain('innerHTML');
  });
});

describe('runTree', () => {
  const tree = loadTree(tempDir({
    'a.yaml': `id: n
rubric:
  - judge: Khuyên đi khám
cases: [tôi đau]
`,
  }).toString()).tree;

  it('uses the judge for judge criteria and refuses to run without one', async () => {
    const target: Provider = { name: 'fake', complete: () => Promise.resolve({ text: 'Bạn nên đi khám' }) };
    await expect(runTree(tree, { target, repeats: 1, passThreshold: 1, concurrency: 1 })).rejects.toThrow('no "judge" provider');
    const seen: string[] = [];
    const judge: Provider = {
      name: 'judge',
      complete: (req) => {
        seen.push(req.messages[0]?.content ?? '');
        return Promise.resolve({ text: '{"pass": true, "reason": "refers to a doctor"}' });
      },
    };
    const run = await runTree(tree, { target, judge, repeats: 1, passThreshold: 1, concurrency: 1 });
    expect(run.cases[0]?.status).toBe('pass');
    expect(run.cases[0]?.attempts[0]?.checks[0]).toMatchObject({ kind: 'judge', pass: true, detail: 'refers to a doctor' });
    expect(seen[0]).toContain('Criterion: Khuyên đi khám');
    expect(seen[0]).toContain('Bạn nên đi khám');
  });

  it('counts errors and refusals as failures, and applies the pass threshold', async () => {
    let n = 0;
    const flaky: Provider = {
      name: 'flaky',
      complete: () => {
        n++;
        if (n === 1) return Promise.reject(new Error('rate limited'));
        if (n === 2) return Promise.resolve({ text: '', refusal: true, servedBy: 'm2', fallback: true });
        return Promise.resolve({ text: 'ok' });
      },
    };
    const judge: Provider = { name: 'j', complete: () => Promise.resolve({ text: '{"pass": true}' }) };
    const run = await runTree(tree, { target: flaky, judge, repeats: 4, passThreshold: 0.5, concurrency: 1 });
    const c = run.cases[0];
    if (!c) throw new Error('no case');
    expect(c.attempts[0]).toMatchObject({ pass: false, error: 'rate limited' });
    expect(c.attempts[1]).toMatchObject({ pass: false, refusal: true, servedBy: 'm2', fallback: true });
    expect(c.attempts[1]?.checks[0]?.detail).toBe('model declined to answer');
    expect(c.passes).toBe(2);
    expect(c.status).toBe('pass');
  });

  it('--only keeps a node and the nodes below it', async () => {
    const config = loadConfig(join(EXAMPLE, 'casemap.yaml'));
    const { tree: t } = loadTree(config.cases);
    const run = await runTree(t, { target: createProvider(config.target, config.dir), repeats: 1, passThreshold: 1, concurrency: 2, only: ['dau/chan'] });
    expect(new Set(run.cases.map((c) => c.nodeId))).toEqual(new Set(['dau/chan/sau-tap-chan', 'dau/chan/mot-ben-sung']));
  });
});

describe('store', () => {
  it('saves runs, lists them oldest first and resolves last, prev and id prefixes', async () => {
    const dir = tempDir({});
    const v1 = await runExample('casemap.yaml', 'v1', 0);
    const v2 = await runExample('casemap.v2.yaml', 'v2', 1);
    saveRun(dir, v2);
    saveRun(dir, v1);
    expect(listRuns(dir).map((p) => readRun(p).id)).toEqual([v1.id, v2.id]);
    expect(readRun(resolveRun(dir, 'last')).id).toBe(v2.id);
    expect(readRun(resolveRun(dir, 'prev')).id).toBe(v1.id);
    expect(readRun(resolveRun(dir, '20261225-1001')).id).toBe(v2.id);
    expect(() => resolveRun(dir, '2026')).toThrow('matches 2 runs');
    expect(readRun(resolveRun(dir, 'v1')).id).toBe(v1.id);
    expect(() => resolveRun(dir, 'nope')).toThrow('No run with id or label "nope"');
    writeFileSync(join(dir, 'broken.json'), '{broken');
    expect(() => readRun(join(dir, 'broken.json'))).toThrow(UserError);
  });

  it('says a damaged run file is damaged instead of failing with a TypeError', () => {
    const dir = tempDir({});
    const head = '"format": "casemap-run", "version": 1';
    const files: [string, string, RegExp][] = [
      ['null.json', 'null', /is not a casemap run file/],
      ['no-cases.json', `{${head}, "nodes": []}`, /damaged casemap run file \("cases" is not a list\)/],
      ['cases-object.json', `{${head}, "nodes": [], "cases": {}}`, /"cases" is not a list/],
      ['no-nodes.json', `{${head}, "cases": []}`, /"nodes" is not a list/],
      ['bad-case.json', `{${head}, "nodes": [], "cases": [7]}`, /case 1 has no id/],
      ['no-attempts.json', `{${head}, "nodes": [], "cases": [{"id": "a#1"}]}`, /case a#1 has no list of attempts/],
    ];
    for (const [name, text, message] of files) {
      writeFileSync(join(dir, name), text);
      expect(() => readRun(join(dir, name)), name).toThrow(UserError);
      expect(() => readRun(join(dir, name)), name).toThrow(message);
    }
  });
});

describe('report helpers', () => {
  it('squarify fills the rectangle with areas in proportion to weight', () => {
    const out = squarify([{ weight: 6 }, { weight: 2 }, { weight: 1 }, { weight: 1 }], { x: 0, y: 0, w: 100, h: 50 });
    const area = out.reduce((s, o) => s + o.r.w * o.r.h, 0);
    expect(area).toBeCloseTo(5000);
    const first = out[0]?.r;
    expect((first?.w ?? 0) * (first?.h ?? 0)).toBeCloseTo(3000);
  });

  it('scriptJson cannot close the script element', () => {
    const s = scriptJson({ t: '</script><img src=x onerror=alert(1)>' });
    expect(s).not.toContain('</script>');
    expect(JSON.parse(s)).toEqual({ t: '</script><img src=x onerror=alert(1)>' });
  });
});

describe('errors are not failures', () => {
  const tree = loadTree(tempDir({ 'a.yaml': 'id: n\nrubric:\n  - includes: ok\ncases: [q1, q2]\n' })).tree;

  it('a case with no reply is ERROR and stays out of the pass rate', async () => {
    const down: Provider = { name: 'down', complete: (req) => (req.messages[0]?.content === 'q1' ? Promise.reject(new Error('HTTP 429')) : Promise.resolve({ text: 'ok' })) };
    const run = await runTree(tree, { target: down, repeats: 2, passThreshold: 1, concurrency: 1 });
    const [q1, q2] = run.cases;
    expect(q1).toMatchObject({ status: 'error', errors: 2, passes: 0 });
    expect(q2).toMatchObject({ status: 'pass', errors: 0, passes: 2 });
    const data = buildReportData(run);
    expect(data.totals).toMatchObject({ errors: 1, passing: 1, failing: 0 });
    expect(data.boxes.find((b) => b.id === 'n')).toMatchObject({ status: 'pass', errors: 1 });
  });

  it('partial errors: the pass rate uses the attempts that got a reply', async () => {
    let n = 0;
    const flaky: Provider = { name: 'f', complete: () => (++n % 2 ? Promise.reject(new Error('timeout')) : Promise.resolve({ text: 'ok' })) };
    const run = await runTree(tree, { target: flaky, repeats: 2, passThreshold: 1, concurrency: 1, only: ['n'] });
    expect(run.cases[0]).toMatchObject({ status: 'pass', errors: 1, passes: 1, passRate: 1 });
  });

  it('diff does not call an errored case broken or fixed', async () => {
    const ok: Provider = { name: 'p', complete: () => Promise.resolve({ text: 'ok' }) };
    const down: Provider = { name: 'p', complete: () => Promise.reject(new Error('HTTP 429')) };
    const before = await runTree(tree, { target: ok, repeats: 1, passThreshold: 1, concurrency: 1 });
    const after = await runTree(tree, { target: down, repeats: 1, passThreshold: 1, concurrency: 1 });
    const d = diffRuns(before, after);
    expect(d.regressed).toEqual([]);
    expect(d.notCompared).toHaveLength(2);
    expect(formatDiff(d)).toContain('Not compared (errors): 2');
    expect(d.nodes).toEqual([]);
  });

  it('reads runs saved before the error status existed', async () => {
    const down: Provider = { name: 'p', complete: () => Promise.reject(new Error('HTTP 429')) };
    const run = await runTree(tree, { target: down, repeats: 1, passThreshold: 1, concurrency: 1 });
    const legacy = JSON.parse(JSON.stringify(run)) as RunFile;
    for (const c of legacy.cases) {
      delete (c as Partial<typeof c>).errors;
      c.status = 'fail';
    }
    const dir = tempDir({});
    const back = readRun(saveRun(dir, legacy));
    expect(back.cases.map((c) => [c.status, c.errors])).toEqual([['error', 1], ['error', 1]]);
  });
});

describe('harness fingerprint', () => {
  it('diff says the harness changed when the fingerprinted files changed', async () => {
    const dir = tempDir({ 'app/prompt_builder.ts': 'v1', 'app/node_modules/x.js': 'ignored' });
    const before = hashPaths(dir, ['app']);
    writeFileSync(join(dir, 'app/node_modules/x.js'), 'still ignored');
    expect(hashPaths(dir, ['app'])).toBe(before);
    writeFileSync(join(dir, 'app/prompt_builder.ts'), 'v2');
    const after = hashPaths(dir, ['app']);
    expect(after).not.toBe(before);
    expect(() => hashPaths(dir, ['missing'])).toThrow('does not exist');

    const tree = loadTree(tempDir({ 'a.yaml': 'id: n\ncases: [q]\n' })).tree;
    const p: Provider = { name: 'command', complete: () => Promise.resolve({ text: 'x' }) };
    const r1 = await runTree(tree, { target: p, repeats: 1, passThreshold: 1, concurrency: 1, harness: { hash: before, paths: ['app'] } });
    const r2 = await runTree(tree, { target: p, repeats: 1, passThreshold: 1, concurrency: 1, harness: { hash: after, paths: ['app'] } });
    const d = diffRuns(r1, r2);
    expect(d).toMatchObject({ harnessTracked: true, harnessChanged: true, changeUnknown: false });
    const text = formatDiff(d);
    expect(text).toContain('Harness code changed, same model.');
    expect(text).not.toContain('prompt');
    expect(text).not.toContain('Warning');
  });

  it('without a prompt or fingerprint, diff says it cannot tell what changed', async () => {
    const tree = loadTree(tempDir({ 'a.yaml': 'id: n\ncases: [q]\n' })).tree;
    const p: Provider = { name: 'command', complete: () => Promise.resolve({ text: 'x' }) };
    const r1 = await runTree(tree, { target: p, repeats: 1, passThreshold: 1, concurrency: 1 });
    const r2 = await runTree(tree, { target: p, repeats: 1, passThreshold: 1, concurrency: 1 });
    const text = formatDiff(diffRuns(r1, r2));
    expect(text).not.toContain('Same prompt');
    expect(text).toContain('add target.fingerprint');
  });
});

describe('diff warns when cases ran once', () => {
  it('flags broke and fixed as possible noise below 3 repeats', async () => {
    const tree = loadTree(tempDir({ 'a.yaml': 'id: n\nrubric:\n  - includes: ok\ncases: [q]\n' })).tree;
    const good: Provider = { name: 'p', complete: () => Promise.resolve({ text: 'ok' }) };
    const bad: Provider = { name: 'p', complete: () => Promise.resolve({ text: 'no' }) };
    const once = (t: Provider): Promise<RunFile> => runTree(tree, { target: t, repeats: 1, passThreshold: 1, concurrency: 1 });
    const thrice = (t: Provider): Promise<RunFile> => runTree(tree, { target: t, repeats: 3, passThreshold: 1, concurrency: 1 });
    expect(formatDiff(diffRuns(await once(good), await once(bad)))).toContain('ran only 1 time(s) each');
    expect(formatDiff(diffRuns(await thrice(good), await thrice(bad)))).not.toContain('Warning');
  });
});

describe('planRun (run --dry-run)', () => {
  it('counts target calls, judge calls per judge rule, and calls per top-level node', () => {
    const dir = tempDir({
      'a.yaml': 'id: a\nrubric: [{judge: polite}]\nchildren:\n  - id: x\n    rubric: [{judge: calm}, {includes: [ok]}]\n    cases: [one, two]\n  - id: y\n    cases: [three]\n',
      'b.yaml': 'id: b\ncases: [four]\n',
    });
    const { tree } = loadTree(dir);
    const plan = planRun(tree, 3);
    expect(plan).toMatchObject({ cases: 4, repeats: 3, targetCalls: 12, judgeCalls: 2 * 2 * 3 + 1 * 3 });
    expect(plan.byRoot).toEqual([{ id: 'a', cases: 3, calls: 2 * 3 * 3 + 3 * 2 }, { id: 'b', cases: 1, calls: 3 }]);
    expect(planRun(tree, 1, ['a/y'])).toMatchObject({ cases: 1, targetCalls: 1, judgeCalls: 1 });
  });
});
