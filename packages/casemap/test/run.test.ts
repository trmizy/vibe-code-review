import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, readSystem } from '../src/config.js';
import { diffRuns, formatDiff } from '../src/diff.js';
import { createProvider, type Provider } from '../src/providers/index.js';
import { renderReport, buildReportData, scriptJson, squarify } from '../src/report.js';
import { runTree, systemHash } from '../src/run.js';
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
