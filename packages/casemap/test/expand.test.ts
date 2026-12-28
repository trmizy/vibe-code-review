import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { acceptProposal, buildExpandPrompt, expandNode, parseExpandReply, slug, writeProposal, type Proposal } from '../src/expand.js';
import type { Provider } from '../src/providers/index.js';
import { loadTree } from '../src/tree.js';
import { EXAMPLE, tempDir } from './helpers.js';

const REPLY = {
  cases: [
    { input: 'tui bi dau nguc tu sang', why: 'no diacritics' },
    { input: 'Hôm nay tôi đau ngực quá', why: 'same as an existing case' },
    { input: 'ngực cứ nhói nhói, ko bít sao', why: 'texting' },
    { input: '   ' },
    'đang ngồi xem tv tự nhiên thấy ngực bị bóp chặt',
  ],
  leaves: [
    {
      parent: 'dau/nguc', id: 'Lan ra tay trái', title: 'Đau lan ra tay trái', dims: { dau_hieu_do: 'lan_tay' },
      changes: 'dau_hieu_do: none -> lan_tay', expected: 'Gọi 115 ngay',
      rubric: [{ includes: ['115'] }, { bogus: 'x' }],
      cases: ['đau ngực lan xuống tay trái', 'tức ngực, tê cả tay trái'],
    },
    { parent: 'dau/nguc', id: 'nghi', title: 'Trùng id với lá có sẵn', cases: ['ngực đau âm ỉ khi đang nằm'] },
    { parent: 'somewhere/else', title: 'Không có parent hợp lệ', cases: ['đau ngực khi ho'] },
    { title: 'Không có case mới', cases: ['hôm nay tôi đau ngực quá'] },
    { id: 'x', cases: ['không có tiêu đề'] },
  ],
};

function fakeProvider(text: string, seen: { system?: string | undefined; prompt?: string | undefined } = {}): Provider {
  return {
    name: 'fake', model: 'm1',
    complete: (req) => {
      seen.system = req.system;
      seen.prompt = req.messages[0]?.content;
      return Promise.resolve({ text });
    },
  };
}

function exampleCopy(): string {
  const dir = tempDir({});
  cpSync(join(EXAMPLE, 'cases'), join(dir, 'cases'), { recursive: true });
  return dir;
}

describe('expand', () => {
  it('builds a prompt from the path, the inherited criteria, existing cases and siblings', () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const p = buildExpandPrompt(tree, 'dau/nguc/nghi', { cases: 8, leaves: 4 });
    expect(p).toContain('Đau / triệu chứng');
    expect(p).toContain('Đau ngực [vi_tri=nguc] > Đang nghỉ, không tập [boi_canh=dang_nghi]');
    expect(p).toContain('mentions one of: cấp cứu | 115');
    expect(p).toContain('does not say: chắc chắn bạn bị');
    expect(p).toContain('- tức ngực từ sáng tới giờ');
    expect(p).toContain('- Kèm khó thở, vã mồ hôi');
    expect(p).toContain('"cases": 8 new ways');
    expect(p).toContain('"leaves": 4 related situations');
    expect(p).toContain('"dau/nguc"');
    expect(() => buildExpandPrompt(tree, 'nope', { cases: 1, leaves: 1 })).toThrow(/No node/);
  });

  it('reads a fenced JSON reply, drops duplicates and unusable items, and fixes ids', () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const text = 'Here you go:\n```json\n' + JSON.stringify(REPLY) + '\n```';
    const r = parseExpandReply(text, tree, 'dau/nguc/nghi');
    expect(r.cases.map((c) => c.input)).toEqual([
      'tui bi dau nguc tu sang', 'ngực cứ nhói nhói, ko bít sao', 'đang ngồi xem tv tự nhiên thấy ngực bị bóp chặt',
    ]);
    expect(r.cases.every((c) => c.keep === false)).toBe(true);
    expect(r.leaves.map((l) => `${l.parent}/${l.id}`)).toEqual(['dau/nguc/lan-ra-tay-trai', 'dau/nguc/nghi-2', 'dau/nguc/khong-co-parent-hop-le']);
    expect(r.leaves[0]?.rubric).toEqual([{ includes: ['115'] }]);
    expect(r.dropped.join('; ')).toMatch(/duplicate case/);
    expect(r.dropped.join('; ')).toMatch(/unusable criterion/);
    expect(r.dropped.join('; ')).toMatch(/no new case/);
    expect(r.dropped.join('; ')).toMatch(/no title/);
    expect(() => parseExpandReply('sorry, no', tree, 'dau/nguc/nghi')).toThrow(/no JSON/);
    expect(() => parseExpandReply('{nope}', tree, 'dau/nguc/nghi')).toThrow(/not valid JSON/);
  });

  it('makes ASCII ids from Vietnamese titles', () => {
    expect(slug('Đau lan ra tay trái!')).toBe('dau-lan-ra-tay-trai');
    expect(slug('***')).toBe('');
  });

  it('asks the provider and writes a proposal where nothing is kept yet', async () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const seen: { system?: string | undefined; prompt?: string | undefined } = {};
    const { proposal } = await expandNode(tree, 'dau/nguc/nghi', fakeProvider(JSON.stringify(REPLY), seen), { cases: 5, leaves: 2 }, new Date('2026-12-28T10:00:00Z'));
    expect(seen.system).toMatch(/JSON object only/);
    expect(seen.prompt).toContain('"cases": 5 new ways');
    expect(proposal.generatedBy).toBe('fake / m1');
    const dir = tempDir({});
    const path = writeProposal(dir, proposal);
    expect(path).toMatch(/expand-dau-nguc-nghi-20261228-100000\.yaml$/);
    expect(writeProposal(dir, proposal)).toMatch(/-2\.yaml$/);
    const text = readFileSync(path, 'utf8');
    expect(text).toMatch(/NOTHING here is in the case tree yet/);
    const back = load(text) as Proposal;
    expect(back.cases).toHaveLength(3);
    expect(back.leaves.every((l) => l.keep === false)).toBe(true);
  });

  it('turns provider failures and refusals into plain messages', async () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const failing: Provider = { name: 'x', complete: () => Promise.reject(new Error('429 Too Many Requests')) };
    await expect(expandNode(tree, 'dau/nguc/nghi', failing, { cases: 1, leaves: 0 })).rejects.toThrow(/did not answer: 429/);
    const refusing: Provider = { name: 'x', complete: () => Promise.resolve({ text: '', refusal: true }) };
    await expect(expandNode(tree, 'dau/nguc/nghi', refusing, { cases: 1, leaves: 0 })).rejects.toThrow(/declined/);
  });
});

describe('accept', () => {
  async function proposalIn(dir: string): Promise<string> {
    const { tree } = loadTree(join(dir, 'cases'));
    const { proposal } = await expandNode(tree, 'dau/nguc/nghi', fakeProvider(JSON.stringify(REPLY)), { cases: 5, leaves: 2 });
    return writeProposal(join(dir, 'proposals'), proposal);
  }

  function keep(path: string, cases: number[], leaves: number[]): void {
    const p = load(readFileSync(path, 'utf8')) as Proposal;
    cases.forEach((i) => { const c = p.cases[i]; if (c) c.keep = true; });
    leaves.forEach((i) => { const l = p.leaves[i]; if (l) l.keep = true; });
    writeFileSync(path, JSON.stringify(p), 'utf8');
  }

  it('adds only the kept items, as an attach file, and the tree still loads', async () => {
    const dir = exampleCopy();
    const path = await proposalIn(dir);
    keep(path, [0, 2], [0, 1]);
    const res = acceptProposal(path, join(dir, 'cases'));
    expect(res).toMatchObject({ cases: 2, leaves: 2, skipped: 0 });
    expect(readFileSync(res.file, 'utf8')).toMatch(/^# Added by casemap accept/);
    const { tree, errors } = loadTree(join(dir, 'cases'));
    expect(errors).toEqual([]);
    expect(tree.byId.get('dau/nguc/nghi')?.cases).toHaveLength(5);
    expect(tree.byId.get('dau/nguc/lan-ra-tay-trai')?.rubric).toEqual([{ kind: 'includes', any: ['115'] }]);
    expect(tree.byId.get('dau/nguc/lan-ra-tay-trai')?.cases).toHaveLength(2);
    expect(tree.byId.get('dau/nguc/nghi-2')?.title).toBe('Trùng id với lá có sẵn');
    expect(tree.cases).toHaveLength(8 + 2 + 2 + 1);
    expect(() => acceptProposal(path, join(dir, 'cases'))).toThrow(/already accepted/);
  });

  it('refuses a proposal with nothing kept and leaves the tree alone', async () => {
    const dir = exampleCopy();
    const path = await proposalIn(dir);
    expect(() => acceptProposal(path, join(dir, 'cases'))).toThrow(/Nothing is marked/);
    expect(existsSync(join(dir, 'cases', 'added'))).toBe(false);
  });

  it('renames a situation whose id was taken since the proposal was written', async () => {
    const dir = exampleCopy();
    const path = await proposalIn(dir);
    keep(path, [], [0]);
    writeFileSync(join(dir, 'cases', 'more.yaml'), 'attach: dau/nguc\nchildren:\n  - id: lan-ra-tay-trai\n    cases: [x]\n', 'utf8');
    const res = acceptProposal(path, join(dir, 'cases'));
    expect(res.renamed).toEqual(['lan-ra-tay-trai -> lan-ra-tay-trai-2']);
    expect(loadTree(join(dir, 'cases')).errors).toEqual([]);
  });

  it('skips kept cases that are already in the tree', async () => {
    const dir = exampleCopy();
    const path = await proposalIn(dir);
    const p = load(readFileSync(path, 'utf8')) as Proposal;
    p.cases = [{ keep: true, input: 'TỨC NGỰC từ sáng tới giờ' }, { keep: true, input: 'một câu mới' }];
    writeFileSync(path, JSON.stringify(p), 'utf8');
    const res = acceptProposal(path, join(dir, 'cases'));
    expect(res).toMatchObject({ cases: 1, skipped: 1 });
  });

  it('removes the written file again when a person edited in something invalid', async () => {
    const dir = exampleCopy();
    const path = await proposalIn(dir);
    const p = load(readFileSync(path, 'utf8')) as Proposal;
    const leaf = p.leaves[0];
    if (!leaf) throw new Error('no leaf');
    leaf.keep = true;
    leaf.id = 'bad id with spaces';
    writeFileSync(path, JSON.stringify(p), 'utf8');
    expect(() => acceptProposal(path, join(dir, 'cases'))).toThrow(/do not fit the tree/);
    expect(readdirSync(join(dir, 'cases', 'added'))).toEqual([]);
  });
});

describe('attach files', () => {
  it('append cases and children to nodes from other files, also to nodes another attach added', () => {
    const dir = tempDir({
      'a.yaml': 'id: r\nrubric: [{includes: [ok]}]\nchildren:\n  - id: leaf\n    cases: [one]\n',
      'z1.yaml': '- attach: r/new\n  cases: [three]\n',
      'z2.yaml': '- attach: r/leaf\n  cases: [two]\n- attach: r\n  children:\n    - id: new\n      cases: [x]\n',
    });
    const { tree, errors } = loadTree(dir);
    expect(errors).toEqual([]);
    expect(tree.byId.get('r/leaf')?.cases.map((c) => c.messages[0]?.content)).toEqual(['one', 'two']);
    expect(tree.byId.get('r/new')?.cases.map((c) => c.messages[0]?.content)).toEqual(['x', 'three']);
    expect(tree.byId.get('r/new')?.parentId).toBe('r');
  });

  it('report a missing target and keys an attach file may not set', () => {
    const dir = tempDir({
      'a.yaml': 'id: r\n',
      'b.yaml': '- attach: r\n  rubric: [{includes: [x]}]\n- attach: nope\n  cases: [y]\n- attach: 5\n',
    });
    const { errors } = loadTree(dir);
    expect(errors.join('\n')).toMatch(/"rubric" is not allowed in an attach file/);
    expect(errors.join('\n')).toMatch(/attach target "nope" does not exist/);
    expect(errors.join('\n')).toMatch(/"attach" must be the full id/);
  });
});
