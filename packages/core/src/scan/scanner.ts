import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import ignore, { type Ignore } from 'ignore';

/**
 * Quét repo: tôn trọng .gitignore (kể cả .gitignore lồng), bỏ thư mục build/dependency, file .env*,
 * file minified, file nhị phân và file quá lớn. Không theo symlink (tránh vòng lặp và ra ngoài repo).
 */

export type SkipReason =
  | 'ignored-dir'
  | 'gitignore'
  | 'env-file'
  | 'minified'
  | 'too-large'
  | 'binary'
  | 'symlink'
  | 'unreadable';

export interface ScannedFile {
  /** Đường dẫn tương đối, dùng `/`. */
  path: string;
  size: number;
  mtimeMs: number;
  /** Rỗng khi `reused`. */
  content: string;
  /** File không đổi so với lần trước (theo reuse), không đọc lại nội dung. */
  reused?: boolean;
}

export interface SkippedEntry {
  path: string;
  reason: SkipReason;
}

export interface ScanOptions {
  /** Đuôi file cần lấy (viết thường, có dấu chấm). */
  extensions: ReadonlySet<string>;
  /** Mặc định 600 KB. */
  maxFileSize?: number;
  /** Tên file cấu hình cần ghi nhận vị trí (tsconfig.json, pyproject.toml...). Không đọc nội dung. */
  markerNames?: ReadonlySet<string>;
  /** Trả về true nếu kết quả cũ của file còn dùng được (cùng kích thước và thời gian sửa). */
  reuse?: (path: string, size: number, mtimeMs: number) => boolean;
}

export interface ScanResult {
  files: ScannedFile[];
  /**
   * File/thư mục bị bỏ qua. Thư mục bị bỏ chỉ ghi một lần. File chỉ ghi khi có đuôi cần lấy,
   * riêng .env* luôn ghi để người dùng biết chúng không bị đọc.
   */
  skipped: SkippedEntry[];
  /** Đường dẫn các file khớp markerNames. */
  markers: string[];
}

export const DEFAULT_MAX_FILE_SIZE = 600 * 1024;

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt', '.output', '.svelte-kit',
  '.turbo', '.cache', '.parcel-cache', 'coverage', '.nyc_output', '__pycache__', '.venv', 'venv', '.tox',
  '.nox', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'site-packages', '.eggs', 'target', '.gradle',
  '.idea', '.vscode-test', 'bower_components', 'jspm_packages', '.serverless', '.terraform', '.expo',
  'storybook-static', '.docusaurus', '.vercel', '.netlify', '.angular', 'vendor',
]);

const MINIFIED_NAME = /[.-]min\.[cm]?js$|\.bundle\.js$|\.chunk\.js$/i;

function extOf(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) return '.d.ts';
  const dot = lower.lastIndexOf('.');
  return dot <= 0 ? '' : lower.slice(dot);
}

/** File được nhận: theo đuôi (`.ts`) hoặc theo đúng tên (`serverless.yml`). */
function accepts(extensions: ReadonlySet<string>, name: string): boolean {
  return extensions.has(extOf(name)) || extensions.has(name.toLowerCase());
}

/** Heuristic cho code đã minify: vài dòng rất dài. */
export function looksMinified(content: string): boolean {
  if (content.length < 2000) return false;
  let lines = 1;
  let longest = 0;
  let current = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) {
      lines++;
      if (current > longest) longest = current;
      current = 0;
    } else {
      current++;
    }
  }
  if (current > longest) longest = current;
  const average = content.length / lines;
  return longest > 1000 && average > 200;
}

interface IgnoreLayer {
  /** Thư mục chứa .gitignore, tương đối với gốc ('' là gốc). */
  base: string;
  ig: Ignore;
}

function isIgnored(layers: readonly IgnoreLayer[], relPath: string, isDir: boolean): boolean {
  for (const { base, ig } of layers) {
    const sub = base === '' ? relPath : relPath.slice(base.length + 1);
    if (ig.ignores(isDir ? `${sub}/` : sub)) return true;
  }
  return false;
}

export async function scanRepo(root: string, options: ScanOptions): Promise<ScanResult> {
  const maxSize = options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
  const files: ScannedFile[] = [];
  const skipped: SkippedEntry[] = [];
  const markers: string[] = [];
  const candidates: { rel: string; abs: string }[] = [];

  async function walk(relDir: string, layers: IgnoreLayer[]): Promise<void> {
    const absDir = relDir === '' ? root : join(root, relDir);
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      skipped.push({ path: relDir || '.', reason: 'unreadable' });
      return;
    }
    let current = layers;
    if (entries.some((e) => e.isFile() && e.name === '.gitignore')) {
      try {
        const text = await readFile(join(absDir, '.gitignore'), 'utf8');
        current = [...layers, { base: relDir, ig: ignore().add(text) }];
      } catch {
        // .gitignore không đọc được: tiếp tục như không có.
      }
    }
    // Venv đặt tên tự do (env/, .env-py/...) được nhận ra qua pyvenv.cfg.
    if (relDir !== '' && entries.some((e) => e.isFile() && e.name === 'pyvenv.cfg')) {
      skipped.push({ path: relDir, reason: 'ignored-dir' });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: string[] = [];
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : posix.join(relDir, entry.name);
      if (entry.isSymbolicLink()) {
        if (accepts(options.extensions, entry.name)) skipped.push({ path: rel, reason: 'symlink' });
        continue;
      }
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.endsWith('.egg-info')) {
          skipped.push({ path: rel, reason: 'ignored-dir' });
        } else if (isIgnored(current, rel, true)) {
          skipped.push({ path: rel, reason: 'gitignore' });
        } else {
          subdirs.push(rel);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (options.markerNames?.has(entry.name) && !isIgnored(current, rel, false)) markers.push(rel);
      if (/^\.env(\..*)?$/i.test(entry.name)) {
        skipped.push({ path: rel, reason: 'env-file' });
        continue;
      }
      if (!accepts(options.extensions, entry.name)) continue;
      if (isIgnored(current, rel, false)) {
        skipped.push({ path: rel, reason: 'gitignore' });
        continue;
      }
      if (MINIFIED_NAME.test(entry.name)) {
        skipped.push({ path: rel, reason: 'minified' });
        continue;
      }
      candidates.push({ rel, abs: join(absDir, entry.name) });
    }
    for (const sub of subdirs) await walk(sub, current);
  }

  await walk('', []);

  // Đọc file song song có giới hạn.
  const results: (ScannedFile | SkippedEntry)[] = new Array(candidates.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < candidates.length) {
      const i = next++;
      const c = candidates[i];
      if (!c) continue;
      results[i] = await readCandidate(c.rel, c.abs, maxSize, options.reuse);
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, candidates.length) }, worker));
  for (const r of results) {
    if ('reason' in r) skipped.push(r);
    else files.push(r);
  }
  return { files, skipped, markers };
}

async function readCandidate(
  rel: string,
  abs: string,
  maxSize: number,
  reuse: ScanOptions['reuse'],
): Promise<ScannedFile | SkippedEntry> {
  try {
    const info = await lstat(abs);
    if (info.size > maxSize) return { path: rel, reason: 'too-large' };
    if (reuse?.(rel, info.size, info.mtimeMs)) return { path: rel, size: info.size, mtimeMs: info.mtimeMs, content: '', reused: true };
    const buf = await readFile(abs);
    if (buf.includes(0)) return { path: rel, reason: 'binary' };
    const content = buf.toString('utf8');
    if (looksMinified(content)) return { path: rel, reason: 'minified' };
    return { path: rel, size: info.size, mtimeMs: info.mtimeMs, content };
  } catch {
    return { path: rel, reason: 'unreadable' };
  }
}
