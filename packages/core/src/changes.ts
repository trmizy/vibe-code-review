import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { CodeGraph } from './graph.js';
import { buildIndex, type FileIndex, type Indexer, type RepoState } from './indexer.js';
import { L } from './l10n.js';
import type { CodeNode } from './model.js';

/**
 * "Vừa sửa": so code hiện tại với HEAD.
 * Chỉ chạy các lệnh git đọc (rev-parse, status, diff, cat-file), tắt mọi cấu hình có thể làm git chạy
 * chương trình khác (fsmonitor, diff ngoài, textconv), nên không chạy code nào của repo.
 */

export type FileChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface ChangedFile {
  path: string;
  status: FileChangeStatus;
  oldPath?: string;
  /** Khoảng dòng bị đổi ở bản hiện tại (rỗng với file xoá; cả file với file mới). */
  ranges: [number, number][];
}

export interface ChangedSymbol {
  id: string;
  change: 'modified' | 'added';
}

export interface DeletedSymbol {
  /** Id ở phiên bản HEAD. */
  id: string;
  kind: CodeNode['kind'];
  name: string;
  qualifiedName: string;
  file: string;
  line: number;
  /** Nơi trong code hiện tại vẫn còn nhắc tới tên này (trước đây gọi tới nó). */
  stillCalledBy: { id: string; file: string; line: number }[];
}

export interface ChangeReport {
  status: 'ok' | 'not-git' | 'git-missing' | 'error';
  message?: string;
  /** Repo chưa có commit nào: mọi file coi là mới. */
  noCommits: boolean;
  files: ChangedFile[];
  changed: ChangedSymbol[];
  deleted: DeletedSymbol[];
}

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

/** Cấu hình ép buộc cho mọi lệnh git: không gọi chương trình ngoài. */
const SAFE_GIT_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.quotePath=false'];

export const defaultGitRunner: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      [...SAFE_GIT_CONFIG, ...args],
      { cwd, maxBuffer: 128 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { stderr?: string };
          e.stderr = String(stderr);
          reject(e);
        } else resolve(String(stdout));
      },
    );
  });

/** Đọc các khoảng dòng ở bản mới từ `git diff -U0`. */
export function parseDiffHunks(diff: string): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  let current: string | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      current = target === '/dev/null' ? undefined : target.replace(/^b\//, '');
      if (current && !out.has(current)) out.set(current, []);
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && current) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      // count = 0: chỉ xoá dòng, sau dòng `start`; đánh dấu dòng đó và dòng kế tiếp.
      out.get(current)?.push(count === 0 ? [Math.max(1, start), start + 1] : [start, start + count - 1]);
    }
  }
  return out;
}

/** Đọc `git status --porcelain=v1 -z`. Đường dẫn tương đối với gốc repo git. */
export function parseStatusZ(text: string): { path: string; oldPath?: string; x: string; y: string }[] {
  const parts = text.split('\0');
  const out: { path: string; oldPath?: string; x: string; y: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0] ?? ' ';
    const y = entry[1] ?? ' ';
    const path = entry.slice(3);
    if (x === 'R' || x === 'C') {
      const oldPath = parts[++i];
      out.push({ path, x, y, ...(oldPath ? { oldPath } : {}) });
    } else out.push({ path, x, y });
  }
  return out;
}

/** Node trong cùng chứa mỗi dòng bị đổi; dòng ngoài mọi hàm thì tính cho node file. */
export function nodesTouched(nodes: readonly CodeNode[], ranges: readonly [number, number][]): Set<string> {
  const out = new Set<string>();
  const fileNode = nodes.find((n) => n.kind === 'file');
  const symbols = nodes.filter((n) => n.kind !== 'file' && n.kind !== 'folder' && n.kind !== 'table');
  for (const [start, end] of ranges) {
    for (let line = start; line <= end && line - start < 5000; line++) {
      let best: CodeNode | undefined;
      for (const n of symbols) {
        if (line < n.startLine || line > n.endLine) continue;
        if (!best || n.endLine - n.startLine < best.endLine - best.startLine) best = n;
      }
      const hit = best ?? fileNode;
      if (hit) out.add(hit.id);
    }
  }
  return out;
}

function symbolKey(n: CodeNode): string {
  return `${n.kind}:${n.qualifiedName}`;
}

/** Thay đổi so với HEAD cho thư mục `root` (có thể là thư mục con của repo git). */
export async function analyzeChanges(indexer: Indexer, state: RepoState, root: string, git: GitRunner = defaultGitRunner): Promise<ChangeReport> {
  const empty = (status: ChangeReport['status'], message: string): ChangeReport => ({ status, message, noCommits: false, files: [], changed: [], deleted: [] });
  let prefix: string;
  try {
    prefix = (await git(['rev-parse', '--show-prefix'], root)).trim();
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === 'ENOENT') return empty('git-missing', L('Không tìm thấy lệnh git trên máy.', 'The git command was not found on this machine.'));
    return empty('not-git', L('Thư mục này không nằm trong git repo.', 'This folder is not inside a git repository.'));
  }
  let noCommits = false;
  try {
    await git(['rev-parse', '--verify', '-q', 'HEAD'], root);
  } catch {
    noCommits = true;
  }
  const strip = (p: string): string | undefined => (p.startsWith(prefix) ? p.slice(prefix.length) : undefined);
  try {
    const status = parseStatusZ(await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], root));
    const hunks = noCommits ? new Map<string, [number, number][]>() : parseDiffHunks(await git(['diff', 'HEAD', '--relative', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '-M', '--', '.'], root));
    const files: ChangedFile[] = [];
    for (const entry of status) {
      const path = strip(entry.path);
      if (path === undefined || path.endsWith('/')) continue;
      const oldPath = entry.oldPath ? strip(entry.oldPath) : undefined;
      let fileStatus: FileChangeStatus;
      if (entry.x === '?' || (noCommits && entry.x !== 'D')) fileStatus = noCommits && entry.x !== '?' ? 'added' : 'untracked';
      else if (entry.x === 'D' || entry.y === 'D') fileStatus = 'deleted';
      else if (entry.x === 'R') fileStatus = 'renamed';
      else if (entry.x === 'A') fileStatus = 'added';
      else fileStatus = 'modified';
      const known = state.files.get(path);
      const wholeFile: [number, number][] = known ? [[1, Math.max(1, known.nodes.find((n) => n.kind === 'file')?.endLine ?? 1)]] : [];
      const ranges = fileStatus === 'deleted' ? [] : fileStatus === 'untracked' || fileStatus === 'added' ? wholeFile : (hunks.get(path) ?? []);
      files.push({ path, status: fileStatus, ranges, ...(oldPath !== undefined ? { oldPath } : {}) });
    }

    // Chỉ quan tâm file có trên bản đồ (bỏ file không hỗ trợ / bị bỏ qua), trừ file đã xoá có code cũ.
    const supported = files.filter((f) => state.files.has(f.path) || (f.status === 'deleted' && indexer.adapterFor(f.path)) || (f.oldPath && indexer.adapterFor(f.oldPath)));

    // Bản HEAD của các file đã đổi.
    const oldFiles = new Map<string, FileIndex>();
    if (!noCommits) {
      for (const f of supported) {
        if (f.status === 'untracked' || f.status === 'added') continue;
        const source = f.oldPath ?? f.path;
        try {
          const text = await git(['cat-file', 'blob', `HEAD:${posix.join(prefix, source)}`], root);
          oldFiles.set(source, await indexer.indexFile(source, text));
        } catch {
          // File không có ở HEAD (ví dụ thêm rồi đổi tên): coi như mới.
        }
      }
    }

    const changed: ChangedSymbol[] = [];
    const deleted: CodeNode[] = [];
    for (const f of supported) {
      const current = state.files.get(f.path);
      const old = oldFiles.get(f.oldPath ?? f.path);
      const oldKeys = new Set((old?.nodes ?? []).map(symbolKey));
      if (current) {
        const currentKeys = new Set(current.nodes.map(symbolKey));
        const added = current.nodes.filter((n) => n.kind !== 'file' && !oldKeys.has(symbolKey(n)));
        for (const n of added) changed.push({ id: n.id, change: 'added' });
        const addedIds = new Set(added.map((n) => n.id));
        if (old) {
          for (const id of nodesTouched(current.nodes, f.ranges)) if (!addedIds.has(id)) changed.push({ id, change: 'modified' });
          for (const n of old.nodes) if (n.kind !== 'file' && !currentKeys.has(symbolKey(n))) deleted.push(n);
        } else {
          const fileNode = current.nodes.find((n) => n.kind === 'file');
          if (fileNode) changed.push({ id: fileNode.id, change: 'added' });
        }
      } else if (old) {
        for (const n of old.nodes) if (n.kind !== 'file') deleted.push(n);
      }
    }

    return { status: 'ok', noCommits, files: supported, changed: dedupe(changed), deleted: deleted.length ? await stillCalled(state, oldFiles, supported, deleted, root) : [] };
  } catch (err) {
    const e = err as Error & { stderr?: string };
    return { ...empty('error', `${L('Lỗi khi đọc git', 'Error reading git')}: ${(e.stderr || e.message).trim().slice(0, 300)}`), noCommits };
  }
}

function dedupe(list: ChangedSymbol[]): ChangedSymbol[] {
  const seen = new Map<string, ChangedSymbol>();
  for (const c of list) if (!seen.has(c.id) || c.change === 'added') seen.set(c.id, c);
  return [...seen.values()];
}

/**
 * Hàm bị xoá còn bị gọi ở đâu: dựng lại đồ thị như ở HEAD (thay các file đã đổi bằng bản cũ),
 * lấy nơi từng gọi hàm đó, rồi xem code hiện tại của nơi đó còn nhắc tên hàm không.
 */
async function stillCalled(state: RepoState, oldFiles: Map<string, FileIndex>, files: ChangedFile[], deleted: CodeNode[], root: string): Promise<DeletedSymbol[]> {
  const oldState: RepoState = { ...state, files: new Map(state.files) };
  for (const f of files) {
    if (f.status === 'untracked' || f.status === 'added') oldState.files.delete(f.path);
    if (f.oldPath) oldState.files.delete(f.path);
    const old = oldFiles.get(f.oldPath ?? f.path);
    if (old) oldState.files.set(f.oldPath ?? f.path, old);
  }
  const oldIndex = buildIndex(oldState);
  const oldGraph = new CodeGraph(oldIndex.nodes, oldIndex.edges);
  const current = new Map<string, CodeNode>();
  for (const fi of state.files.values()) for (const n of fi.nodes) current.set(n.id, n);
  const textCache = new Map<string, string[] | undefined>();
  const linesOf = async (file: string) => {
    if (!textCache.has(file)) textCache.set(file, await readFile(join(root, file), 'utf8').then((t) => t.split(/\r?\n/), () => undefined));
    return textCache.get(file);
  };
  const out: DeletedSymbol[] = [];
  for (const d of deleted) {
    const callers: DeletedSymbol['stillCalledBy'] = [];
    const nameRe = new RegExp(`\\b${d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    for (const e of oldGraph.incomingOf(d.id)) {
      if (!['calls', 'handles', 'uses', 'tests'].includes(e.kind)) continue;
      const caller = current.get(e.from);
      if (!caller || deleted.some((x) => x.id === caller.id)) continue;
      const lines = await linesOf(caller.file);
      if (!lines) continue;
      const from = caller.kind === 'file' ? 1 : caller.startLine;
      const to = caller.kind === 'file' ? lines.length : caller.endLine;
      for (let i = from; i <= to; i++) {
        if (nameRe.test(lines[i - 1] ?? '')) {
          callers.push({ id: caller.id, file: caller.file, line: i });
          break;
        }
      }
    }
    out.push({ id: d.id, kind: d.kind, name: d.name, qualifiedName: d.qualifiedName, file: d.file, line: d.startLine, stillCalledBy: callers });
  }
  return out;
}
