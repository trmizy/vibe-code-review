import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gitInfo } from '../src/node.js';

const base = mkdtempSync(join(tmpdir(), 'codemap-git-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const sha = 'a'.repeat(40);
const sha2 = 'b'.repeat(40);

describe('gitInfo (đọc .git, không chạy git)', () => {
  it('nhánh thường, ref dạng file, tìm từ thư mục con', async () => {
    const repo = join(base, 'r1');
    mkdirSync(join(repo, '.git', 'refs', 'heads', 'feature'), { recursive: true });
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature/login\n');
    writeFileSync(join(repo, '.git', 'refs', 'heads', 'feature', 'login'), `${sha}\n`);
    expect(await gitInfo(join(repo, 'src', 'deep'))).toEqual({ branch: 'feature/login', commit: sha, root: repo });
  });
  it('packed-refs', async () => {
    const repo = join(base, 'r2');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(repo, '.git', 'packed-refs'), `# pack-refs with: peeled\n${sha2} refs/heads/main\n`);
    expect((await gitInfo(repo)).commit).toBe(sha2);
  });
  it('HEAD tách rời và worktree', async () => {
    const repo = join(base, 'r3');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.git', 'HEAD'), `${sha}\n`);
    expect(await gitInfo(repo)).toEqual({ commit: sha, root: repo });
    const wt = join(base, 'wt');
    const wtGit = join(repo, '.git', 'worktrees', 'wt');
    mkdirSync(wtGit, { recursive: true });
    mkdirSync(join(repo, '.git', 'refs', 'heads'), { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${wtGit}\n`);
    writeFileSync(join(wtGit, 'HEAD'), 'ref: refs/heads/hotfix\n');
    writeFileSync(join(wtGit, 'commondir'), '../..\n');
    writeFileSync(join(repo, '.git', 'refs', 'heads', 'hotfix'), `${sha2}\n`);
    expect(await gitInfo(wt)).toEqual({ branch: 'hotfix', commit: sha2, root: wt });
  });
  it('không phải repo git', async () => {
    const plain = join(base, 'plain');
    mkdirSync(plain, { recursive: true });
    const info = await gitInfo(plain);
    expect(info.branch).toBeUndefined();
  });
});
