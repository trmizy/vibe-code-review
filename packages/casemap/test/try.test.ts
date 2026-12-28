import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acceptProposal, readProposal, writeProposal, type Proposal } from '../src/expand.js';
import type { Provider } from '../src/providers/index.js';
import { loadTree } from '../src/tree.js';
import { proposalTree, tryProposal } from '../src/try.js';
import { EXAMPLE, tempDir } from './helpers.js';

function proposal(): Proposal {
  return {
    format: 'casemap-proposal', version: 1, target: 'dau/nguc/nghi', createdAt: '2026-12-28T10:00:00.000Z', generatedBy: 'fake / m1',
    cases: [
      { keep: false, input: 'tui bi dau nguc tu sang', why: 'no diacritics' },
      { keep: true, input: 'ngực cứ nhói nhói, ko bít sao', why: 'texting' },
    ],
    leaves: [
      {
        keep: true, parent: 'dau/nguc', id: 'lan-tay-trai', title: 'Đau lan ra tay trái', dims: { dau_hieu_do: 'lan_tay' },
        changes: 'dau_hieu_do: none -> lan_tay', expected: 'Gọi 115 ngay', rubric: [{ includes: ['tay trái'] }],
        cases: ['đau ngực lan xuống tay trái', 'tức ngực, tê cả tay trái'],
      },
      // Same id as a real leaf: its draft criteria must not mix with the real one's.
      { keep: false, parent: 'dau/nguc', id: 'nghi', title: 'Trùng id', dims: {}, changes: '', expected: '', rubric: [], cases: ['ngực đau âm ỉ khi đang nằm'] },
    ],
  };
}

/** Answers well only when the message mentions "tay" or "sang"; never declines. */
function target(calls: string[] = []): Provider {
  return {
    name: 'fake-target',
    complete: (req) => {
      const text = req.messages.at(-1)?.content ?? '';
      calls.push(text);
      if (/tay/.test(text)) return Promise.resolve({ text: 'Đau lan ra tay trái: gọi 115 ngay.' });
      if (/sang/.test(text)) return Promise.resolve({ text: 'Bạn nên đi cấp cứu.' });
      return Promise.resolve({ text: 'Chắc chắn bạn bị căng cơ, nghỉ ngơi là khỏi.' });
    },
  };
}

const OPTS = { repeats: 2, passThreshold: 1, concurrency: 2, now: new Date('2026-12-28T11:00:00Z') };

describe('try', () => {
  it('puts proposed cases where their criteria apply, without touching the real tree', () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const built = proposalTree(tree, proposal());
    expect(built.tree.cases.map((c) => c.nodeId)).toEqual(['dau/nguc/nghi', 'dau/nguc/nghi', 'dau/nguc/lan-tay-trai', 'dau/nguc/lan-tay-trai', 'dau/nguc/nghi~try']);
    expect(built.tree.byId.get('dau/nguc/lan-tay-trai')?.rubric).toEqual([{ kind: 'includes', any: ['tay trái'] }]);
    expect(built.tree.byId.get('dau/nguc/nghi~try')?.rubric).toEqual([]);
    expect(tree.byId.has('dau/nguc/lan-tay-trai')).toBe(false);
    expect(built.refs[2]).toEqual({ caseId: 'dau/nguc/lan-tay-trai#try-3', kind: 'leaf', index: 0, caseIndex: 0 });

    expect(proposalTree(tree, proposal(), true).tree.cases).toHaveLength(3);
    const bad = proposal();
    (bad.leaves[0] as { parent: string }).parent = 'nope';
    (bad.leaves[1] as { rubric: unknown[] }).rubric = [{ bogus: 1 }];
    expect(() => proposalTree(tree, bad)).toThrow(/parent "nope"[\s\S]*bogus/);
  });

  it('runs them on the target and writes the result next to each item', async () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const p = proposal();
    const calls: string[] = [];
    const summary = await tryProposal(tree, p, { target: target(calls), ...OPTS });
    expect(calls).toHaveLength(10);
    expect(summary).toMatchObject({ tried: 5, pass: 3, fail: 2, error: 0 });

    expect(p.cases[0]?.tried).toEqual({ status: 'pass', passes: 2, attempts: 2, reply: 'Bạn nên đi cấp cứu.' });
    const failed = p.cases[1]?.tried;
    expect(failed).toMatchObject({ status: 'fail', passes: 0, attempts: 2, reply: 'Chắc chắn bạn bị căng cơ, nghỉ ngơi là khỏi.' });
    expect(failed?.failed?.join(' | ')).toMatch(/chắc chắn[\s\S]*115/);
    expect(p.leaves[0]?.tried?.map((t) => t?.status)).toEqual(['pass', 'pass']);
    // The look-alike leaf has no criteria of its own, but inherits the parents': it fails on them.
    expect(p.leaves[1]?.tried?.[0]?.status).toBe('fail');
    expect(p.tried).toEqual({ at: '2026-12-28T11:00:00.000Z', model: 'fake-target', repeats: 2 });
    expect(summary.failing.map((f) => f.where)).toEqual(['new way to say it', 'dau/nguc/nghi']);

    // Trying again with only kept items replaces old results instead of leaving stale ones.
    await tryProposal(tree, p, { target: target(), ...OPTS, repeats: 1 }, true);
    expect(p.cases[0]?.tried).toBeUndefined();
    expect(p.leaves[1]?.tried).toBeUndefined();
    expect(p.cases[1]?.tried?.attempts).toBe(1);
  });

  it('needs a judge when a criterion uses one', async () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const p = proposal();
    (p.leaves[0] as { rubric: unknown[] }).rubric = [{ judge: 'Bảo gọi 115' }];
    await expect(tryProposal(tree, p, { target: target(), ...OPTS })).rejects.toThrow(/no "judge" provider/);
  });

  it('keeps the results in the file, and accept ignores them', async () => {
    const dir = tempDir({});
    cpSync(join(EXAMPLE, 'cases'), join(dir, 'cases'), { recursive: true });
    const { tree } = loadTree(join(dir, 'cases'));
    const p = proposal();
    await tryProposal(tree, p, { target: target(), ...OPTS });
    const path = writeProposal(join(dir, 'proposals'), p);
    expect(readFileSync(path, 'utf8')).toContain('tried:');
    const back = readProposal(path);
    expect(back.cases[1]?.tried?.status).toBe('fail');

    const res = acceptProposal(path, join(dir, 'cases'));
    expect(res).toMatchObject({ cases: 1, leaves: 1 });
    const added = readFileSync(res.file, 'utf8');
    expect(added).not.toContain('tried');
    expect(added).not.toContain('Chắc chắn bạn bị');
  });
});
