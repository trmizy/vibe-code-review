import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * Đọc nhánh và commit hiện tại bằng cách đọc file trong .git (không chạy lệnh git).
 * Hỗ trợ worktree (.git là file "gitdir: ..."), packed-refs và HEAD tách rời (detached).
 */
export interface GitInfo {
  branch?: string;
  commit?: string;
  /** Thư mục gốc của repo (chứa .git). */
  root?: string;
}

async function exists(path: string): Promise<'file' | 'dir' | undefined> {
  try {
    const s = await stat(path);
    return s.isDirectory() ? 'dir' : s.isFile() ? 'file' : undefined;
  } catch {
    return undefined;
  }
}

async function findGitDir(start: string): Promise<{ gitDir: string; root: string } | undefined> {
  let dir = resolve(start);
  for (let i = 0; i < 40; i++) {
    const candidate = join(dir, '.git');
    const kind = await exists(candidate);
    if (kind === 'dir') return { gitDir: candidate, root: dir };
    if (kind === 'file') {
      const text = await readFile(candidate, 'utf8').catch(() => '');
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const target = m[1].trim();
        return { gitDir: isAbsolute(target) ? target : resolve(dir, target), root: dir };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

async function readRef(gitDir: string, commonDir: string, ref: string): Promise<string | undefined> {
  for (const base of [gitDir, commonDir]) {
    const text = await readFile(join(base, ref), 'utf8').catch(() => undefined);
    const sha = text?.trim();
    if (sha && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  }
  const packed = await readFile(join(commonDir, 'packed-refs'), 'utf8').catch(() => '');
  for (const line of packed.split('\n')) {
    const [sha, name] = line.trim().split(' ');
    if (name === ref && sha && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  }
  return undefined;
}

export async function gitInfo(start: string): Promise<GitInfo> {
  const found = await findGitDir(start);
  if (!found) return {};
  const { gitDir, root } = found;
  const commonText = await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => undefined);
  const commonDir = commonText ? resolve(gitDir, commonText.trim()) : gitDir;
  const head = (await readFile(join(gitDir, 'HEAD'), 'utf8').catch(() => '')).trim();
  if (!head) return { root };
  const m = /^ref:\s*(.+)$/.exec(head);
  if (!m?.[1]) return /^[0-9a-f]{40,64}$/.test(head) ? { commit: head, root } : { root };
  const ref = m[1].trim();
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
  const commit = await readRef(gitDir, commonDir, ref);
  return { branch, root, ...(commit ? { commit } : {}) };
}
