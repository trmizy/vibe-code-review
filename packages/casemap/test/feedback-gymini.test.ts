// Fixes for what a real app (HTTP agent, tools called by code, a model behind Ollama) showed.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkTrace, parseTrace } from '../src/criteria.js';
import { diffRuns, formatDiff } from '../src/diff.js';
import { acceptProposal, buildExpandPrompt, languageOf, parseExpandReply, writeProposal, type Proposal } from '../src/expand.js';
import type { Provider } from '../src/providers/index.js';
import { Recorder, recordingProvider, STEPS_PATH } from '../src/record.js';
import { summarize, unseenSteps } from '../src/run.js';
import { loadTree } from '../src/tree.js';
import { proposalTree } from '../src/try.js';
import type { Attempt, RunFile, RunNode, TraceStep } from '../src/types.js';
import { tempDir } from './helpers.js';

const servers: Server[] = [];
const recorders: Recorder[] = [];
afterEach(async () => {
  for (const r of recorders.splice(0)) await r.stop();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(() => r(undefined)));
  }
});

async function ollama(): Promise<{ url: string; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    req.resume().on('end', () => {
      hits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'qwen3', message: { role: 'assistant', content: 'ok' }, done: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

async function recorder(upstream: string, settleMs = 0): Promise<{ rec: Recorder; url: string }> {
  const rec = new Recorder({ upstream, port: 0, host: '127.0.0.1', settleMs }, 5000);
  recorders.push(rec);
  return { rec, url: await rec.start() };
}

const post = (url: string, body: unknown): Promise<Response> => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const chat = (url: string): Promise<Response> => post(`${url}/api/chat`, { model: 'qwen3', messages: [{ role: 'user', content: 'x' }] });

describe('record: what a real HTTP app needed', () => {
  it('a case that called no model has an empty trace: "nothing ran" is a finding, not a missing trace', async () => {
    const up = await ollama();
    const { rec } = await recorder(up.url);
    const app: Provider = { name: 'command', complete: () => Promise.resolve({ text: 'Gọi 115 ngay.' }) };
    const reply = await recordingProvider(app, rec).complete({ messages: [{ role: 'user', content: 'đau ngực' }] });
    expect(reply.trace).toEqual([]);
    expect(checkTrace({ kind: 'notCalls', names: ['model'] }, reply.trace).pass).toBe(true);
    expect(checkTrace({ kind: 'maxCalls', limits: [{ name: 'getUserFitnessContext', max: 1 }] }, reply.trace).pass).toBe(true);
    expect(checkTrace({ kind: 'calls', names: ['model'] }, reply.trace).pass).toBe(false);
  });

  it('takes the steps the app runs itself at /__casemap/steps, in time order with the model calls, and never passes them on', async () => {
    const up = await ollama();
    const { rec, url } = await recorder(up.url);
    const app: Provider = {
      name: 'command',
      async complete() {
        await post(`${url}${STEPS_PATH}`, { name: 'getUserFitnessContext', type: 'tool', input: { userId: 1 } });
        await chat(url);
        await post(`${url}${STEPS_PATH}`, { steps: [{ name: 'findPTCandidates', type: 'tool', input: { budget: 500 } }] });
        return { text: 'done' };
      },
    };
    const reply = await recordingProvider(app, rec).complete({ messages: [{ role: 'user', content: 'tìm PT' }] });
    expect(reply.trace?.map((s) => s.name)).toEqual(['getUserFitnessContext', 'model', 'findPTCandidates']);
    expect(checkTrace({ kind: 'order', names: ['model', 'findPTCandidates'] }, reply.trace).pass).toBe(true);
    expect(checkTrace({ kind: 'calledWith', calls: [{ name: 'findPTCandidates', args: { budget: '500' } }] }, reply.trace).pass).toBe(true);
    expect(up.hits).toEqual(['/api/chat']);
    const bad = await fetch(`${url}${STEPS_PATH}`, { method: 'POST', body: 'not json' });
    expect(bad.status).toBe(400);
  });

  it('merges steps the app reported with start times in time order, and waits settleMs for late calls', async () => {
    const up = await ollama();
    const { rec, url } = await recorder(up.url, 150);
    const t0 = Date.now();
    const app: Provider = {
      name: 'command',
      async complete() {
        await chat(url);
        // A model call the app makes after it has replied.
        setTimeout(() => void chat(url), 30);
        return { text: 'done', trace: [{ name: 'router', type: 'agent', at: t0 - 5 }, { name: 'reply', type: 'agent', at: Date.now() + 100 }] };
      },
    };
    const reply = await recordingProvider(app, rec).complete({ messages: [{ role: 'user', content: 'x' }] });
    expect(reply.trace?.map((s) => s.name)).toEqual(['router', 'model', 'model', 'reply']);
    expect(rec.stray).toBe(0);
  });

  it('reads step start times given in milliseconds, seconds or ISO time', () => {
    const t = parseTrace([{ name: 'a', at: 1798550000000 }, { name: 'b', startedAt: 1798550000.5 }, { name: 'c', time: '2026-12-29T10:00:00.000Z' }, { name: 'd', at: 'soon' }]) as TraceStep[];
    expect(t.map((s) => s.at)).toEqual([1798550000000, 1798550000500, Date.parse('2026-12-29T10:00:00.000Z'), undefined]);
  });
});

const TREE_FILES = {
  'cases/agent.yaml': `id: agent
title: Agent
rubric:
  - calls: [getUserFitnessContext]
  - notCalls: [getTodaySchedule]
children:
  - id: tim-pt
    title: Tìm PT
    dims: { muc_dich: tim_pt }
    children:
      - id: ngan-sach
        title: Có ngân sách
        dims: { ngan_sach: co }
        rubric:
          - includes: ["Ngân sách lấy từ câu nói"]
          - calls: [findPTCandidates]
        cases: [tìm PT dưới 500k]
`,
  'cases/dau.yaml': `id: dau
title: Đau
children:
  - id: nguc
    title: Đau ngực
    dims: { vi_tri: nguc, dau_hieu_do: co }
    cases: [đau ngực]
`,
};
const tree = (): ReturnType<typeof loadTree>['tree'] => loadTree(join(tempDir(TREE_FILES), 'cases')).tree;

describe('expand: what the request holds', () => {
  it('lists only the criteria the node inherits, the dimensions of its own tree, and the step names it may check', () => {
    const p = buildExpandPrompt(tree(), 'agent/tim-pt', { cases: 4, leaves: 2 });
    const criteria = p.slice(p.indexOf('Criteria a good answer'), p.indexOf('Cases already'));
    expect(criteria).toContain('getUserFitnessContext');
    expect(criteria).not.toContain('Ngân sách lấy từ câu nói');
    expect(criteria).not.toContain('findPTCandidates');
    expect(p).toContain('ngan_sach: co');
    expect(p).not.toContain('vi_tri');
    expect(p).not.toContain('dau_hieu_do');
    expect(p).toMatch(/using only these names: getUserFitnessContext, getTodaySchedule, findPTCandidates/);
    expect(p).toContain('{"maxCalls": {"getUserFitnessContext": 1}}');
    expect(p).not.toContain('{"name": {"argument": "value"}}');
  });
});

describe('run and diff: what the rules cannot see, and rules that changed', () => {
  it('names steps the rules refer to that no trace showed (their "did not run" rules pass without evidence)', () => {
    const t = tree();
    const c = t.cases.find((x) => x.nodeId === 'agent/tim-pt/ngan-sach');
    if (!c) throw new Error('no case');
    const a: Attempt = { output: 'ok', pass: true, checks: [], ms: 1, trace: [{ name: 'model' }, { name: 'getUserFitnessContext' }] };
    const r = summarize(c.id, c.nodeId, c.messages, [a], 1);
    expect(unseenSteps(t, [r])).toEqual(['getTodaySchedule', 'findPTCandidates']);
    expect(unseenSteps(t, [summarize(c.id, c.nodeId, c.messages, [{ output: 'ok', pass: true, checks: [], ms: 1 }], 1)])).toEqual([]);
  });

  it('says the criteria changed when only the rules did, and does not call those breaks noise', () => {
    const node = (rubric: RunNode['rubric']): RunNode => ({ id: 'agent', title: 'Agent', parentId: undefined, dims: {}, rubric });
    const att = (pass: boolean): Attempt => ({ output: 'same reply', pass, checks: [], ms: 1 });
    const run = (id: string, rubric: RunNode['rubric'], pass: boolean): RunFile => ({
      format: 'casemap-run', version: 1, id, createdAt: '2026-12-29T00:00:00Z', target: { provider: 'command', systemHash: 'x' },
      repeats: 1, passThreshold: 1, nodes: [node(rubric)],
      cases: [summarize('agent#1', 'agent', [{ role: 'user', content: 'tìm PT' }], [att(pass)], 1)],
    });
    const d = diffRuns(run('v1', [{ kind: 'calls', names: ['a'] }], true), run('v2', [{ kind: 'calls', names: ['a'] }, { kind: 'maxCalls', limits: [{ name: 'a', max: 1 }] }], false));
    expect(d.rulesChangedNodes).toEqual(['agent']);
    expect(d.regressed[0]).toMatchObject({ rulesChanged: true });
    expect(d.regressed[0]?.maybeNoise).toBeUndefined();
    const text = formatDiff(d);
    expect(text).toContain('criteria changed');
    expect(text).toContain('(rules changed)');
    expect(text).not.toContain('may be noise');
  });
});

describe('expand: second round (a proposal from a small local model)', () => {
  const reply = JSON.stringify({
    cases: [
      { input: 'tim pt duoi 3 trieu', why: 'no diacritics', situation: 'ngan-sach' },
      { input: 'kiếm huấn luyện viên giùm', why: 'very short', situation: 'agent/tim-pt/nope' },
    ],
    leaves: [
      { parent: 'agent/tim-pt', title: 'Có ngân sách', cases: ['pt 2 triệu thôi'] },
      {
        parent: 'agent/tim-pt', id: 'tim-pt-khoi-tap', title: 'Chưa tập bao giờ',
        rubric: ['Hỏi mục tiêu trước khi gợi ý PT', { includes: [] }, { bogus: 1 }],
        cases: ['chưa tập bao giờ, muốn tìm PT'],
      },
      { parent: 'agent', title: 'Một tiêu chí, không phải danh sách', rubric: { calls: ['findPTCandidates'] }, cases: ['tìm pt gần nhà'] },
    ],
  });

  it('tells the model about the situations under the target, one style per case, and the language of every text', () => {
    const p = buildExpandPrompt(tree(), 'agent/tim-pt', { cases: 3, leaves: 1 });
    expect(p).toContain('- agent/tim-pt/ngan-sach: Có ngân sách [ngan_sach=co]');
    expect(p).toContain('calls findPTCandidates');
    expect(p).toContain('- tìm PT dưới 500k  (in agent/tim-pt/ngan-sach)');
    expect(p).toMatch(/case 1: no diacritics\n {3}case 2: abbreviations or texting slang\n {3}case 3: typos/);
    expect(p).toContain('set "situation" to its id');
    expect(p).toContain('"changes", "expected" and criteria in Vietnamese. One rule kind per criterion object.');
    expect(p).toContain('every case in Vietnamese, also the one without diacritics');
    expect(p).toContain('Never one the tree already has');
    const leaf = buildExpandPrompt(tree(), 'agent/tim-pt/ngan-sach', { cases: 1, leaves: 1 });
    expect(leaf).not.toContain('More specific situations');
    expect(leaf).not.toContain('"situation"');
  });

  it('places cases in the situation the model named, and reports each unreadable criterion with its reason', () => {
    const r = parseExpandReply(reply, tree(), 'agent/tim-pt');
    expect(r.cases.map((c) => c.situation)).toEqual(['agent/tim-pt/ngan-sach', undefined]);
    expect(r.leaves.map((l) => `${l.parent}/${l.id}`)).toEqual(['agent/tim-pt/khoi-tap', 'agent/mot-tieu-chi-khong-phai-danh-sach']);
    const [first, second] = r.leaves;
    expect(first?.rubric).toEqual([{ judge: 'Hỏi mục tiêu trước khi gợi ý PT' }]);
    expect(first?.rejected?.map((x) => x.criterion)).toEqual([{ includes: [] }, { bogus: 1 }]);
    expect(first?.rejected?.[0]?.error).toMatch(/needs a word or a list of words/);
    expect(second?.rubric).toEqual([{ calls: ['findPTCandidates'] }]);
    expect(second?.rejected).toBeUndefined();
    const notes = r.dropped.join('\n');
    expect(notes).toContain('situation "Có ngân sách" is already in the tree as agent/tim-pt/ngan-sach');
    expect(notes).toContain('"agent/tim-pt/nope" is not a situation under agent/tim-pt');
    expect(r.dropped.filter((d) => d.startsWith('unusable criterion'))).toHaveLength(2);
  });

  it('runs and accepts a case where the model placed it, so that situation\'s criteria apply', () => {
    const dir = tempDir(TREE_FILES);
    const casesDir = join(dir, 'cases');
    const t = loadTree(casesDir).tree;
    const { cases, leaves } = parseExpandReply(reply, t, 'agent/tim-pt');
    const proposal: Proposal = { format: 'casemap-proposal', version: 1, target: 'agent/tim-pt', createdAt: '2026-12-29T10:00:00.000Z', generatedBy: 'fake', cases, leaves };
    const built = proposalTree(t, proposal);
    expect(built.tree.cases.filter((c) => c.id.includes('#try-')).map((c) => c.nodeId).slice(0, 2)).toEqual(['agent/tim-pt/ngan-sach', 'agent/tim-pt']);
    for (const c of proposal.cases) c.keep = true;
    const path = writeProposal(join(dir, 'proposals'), proposal);
    const res = acceptProposal(path, casesDir);
    expect(res.cases).toBe(2);
    const after = loadTree(casesDir);
    expect(after.errors).toEqual([]);
    expect(after.tree.byId.get('agent/tim-pt/ngan-sach')?.cases).toHaveLength(2);
    expect(after.tree.byId.get('agent/tim-pt')?.cases).toHaveLength(1);
  });
});

describe('expand: third round (what a dry run showed)', () => {
  const t = (): ReturnType<typeof loadTree>['tree'] => loadTree(join(tempDir({
    'cases/agent.yaml': `id: agent
title: Agent
children:
  - id: tim-pt
    title: Tìm PT
    rubric:
      - step: agent_block
        includes: [PT_RECOMMENDATIONS]
      - excludes: [chắc chắn]
    children:
      - id: ngan-sach-thang
        title: Ngân sách theo tháng
        rubric:
          - calledWith: { findPTCandidates: { budgetVnd: 3000000, goal: WEIGHT_LOSS } }
            note: Ngân sách lấy từ câu nói
        cases: [tìm PT giảm cân 3 triệu một tháng]
`,
  }), 'cases')).tree;

  it('shows the values a rule checks next to its note, and which step a text rule reads', () => {
    const p = buildExpandPrompt(t(), 'agent/tim-pt', { cases: 2, leaves: 1 });
    expect(p).toContain('calls findPTCandidates with');
    expect(p).toContain('3000000');
    expect(p).toContain('WEIGHT_LOSS');
    expect(p).toContain('(Ngân sách lấy từ câu nói)');
    expect(p).toContain('- what step agent_block wrote mentions one of: PT_RECOMMENDATIONS');
    expect(p).toContain('- does not say: chắc chắn');
    expect(p).toContain('must not contradict the values its criteria check (amounts, goals, days)');
    expect(p).toContain('values a note says come from elsewhere');
    expect(p).toContain('{"step": name, "includes": [words]}');
  });
});

describe('expand: fourth round (a second proposal from the small model)', () => {
  const t = (): ReturnType<typeof loadTree>['tree'] => loadTree(join(tempDir({
    'cases/agent.yaml': `id: agent
title: Agent
children:
  - id: tim-pt
    title: Tìm PT
    rubric:
      - step: agent_block
        includes: [PT_RECOMMENDATIONS]
      - calledWith: { findPTCandidates: { budgetVnd: 3000000 } }
      - calls: [router]
    cases: [tìm PT giảm cân 3 triệu một tháng]
`,
  }), 'cases')).tree;

  it('gives real step names, a real calledWith rule and the step words to copy', () => {
    const p = buildExpandPrompt(t(), 'agent/tim-pt', { cases: 1, leaves: 1 });
    expect(p).toContain('{"calledWith":{"findPTCandidates":{"budgetVnd":3000000}}}');
    expect(p).toContain('{"order": ["agent_block", "findPTCandidates"]}');
    expect(p).toContain('   - agent_block: PT_RECOMMENDATIONS');
    expect(p).toContain('copy them exactly');
  });

  it('splits two rule kinds in one object, and flags step words and steps the tree never checks', () => {
    const reply = JSON.stringify({ leaves: [{
      parent: 'agent', title: 'Ngân sách rất cao',
      rubric: [
        { calls: ['findPTCandidates'], calledWith: { findPTCandidates: { budgetVnd: 10000000 } } },
        { step: 'agent_block', includes: ['PT RECOMMENDATIONS'] },
        { step: 'study_block', includes: ['STUDY_SUPPORT'] },
        { step: 'agent_block', includes: ['PT_RECOMMENDATIONS'] },
      ],
      cases: ['tìm PT 10 triệu một tháng'],
    }] });
    const r = parseExpandReply(reply, t(), 'agent/tim-pt');
    expect(r.leaves[0]?.rubric).toHaveLength(5);
    expect(r.leaves[0]?.rubric.slice(0, 2)).toEqual([{ calls: ['findPTCandidates'] }, { calledWith: { findPTCandidates: { budgetVnd: 10000000 } } }]);
    const notes = r.dropped.filter((d) => d.startsWith('check criterion'));
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('the tree never checks "PT RECOMMENDATIONS" in step agent_block (known: PT_RECOMMENDATIONS)');
    expect(notes[1]).toContain('no rule in the tree checks a step named "study_block"');
  });

  it('names the language only when the cases are written in it', () => {
    expect(languageOf(['tìm PT giảm cân', 'tim pt giam can', 'pt 3tr thôi'])).toBe('Vietnamese');
    expect(languageOf(['find a trainer', 'tim pt giam can'])).toBeUndefined();
    expect(languageOf([])).toBeUndefined();
  });
});

describe('expand: examples never contradict the target', () => {
  it('uses the tree\'s own order rule, and a step the target must never call only as a notCalls example', () => {
    const files = (order: string): Record<string, string> => ({
      'cases/agent.yaml': `id: agent
title: Agent
rubric:
  - notCalls: [createPTContractDraft]
children:
  - id: tim-pt
    title: Tìm PT
    rubric:
      - calls: [createPTContractDraft]${order}
      - maxCalls: { getUserFitnessContext: 1 }
      - calls: [findPTCandidates]
    cases: [tìm PT]
`,
    });
    const own = buildExpandPrompt(loadTree(join(tempDir(files('\n      - order: [getUserFitnessContext, findPTCandidates]')), 'cases')).tree, 'agent/tim-pt', { cases: 1, leaves: 1 });
    expect(own).toContain('{"order":["getUserFitnessContext","findPTCandidates"]}');
    expect(own).toContain('{"notCalls": ["createPTContractDraft"]}');
    expect(own).toContain('{"calls": ["getUserFitnessContext"]}');
    expect(own).not.toContain('{"order": ["createPTContractDraft"');
    const made = buildExpandPrompt(loadTree(join(tempDir(files('')), 'cases')).tree, 'agent/tim-pt', { cases: 1, leaves: 1 });
    expect(made).toContain('{"order": ["getUserFitnessContext", "findPTCandidates"]}');
    expect(made).toContain('{"maxCalls": {"getUserFitnessContext": 1}}');
  });
});
