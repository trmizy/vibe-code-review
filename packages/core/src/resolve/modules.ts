import { posix } from 'node:path';

/** Cấu hình `paths`/`baseUrl` của một tsconfig/jsconfig (đường dẫn tương đối với gốc repo). */
export interface TsPathConfig {
  /** Thư mục chứa tsconfig. */
  dir: string;
  /** Thư mục baseUrl (đã quy về gốc repo), nếu có. */
  baseUrl?: string;
  /** [mẫu, các đích] với đích đã quy về gốc repo. */
  paths: [string, string[]][];
}

const TS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_TO_TS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.jsx'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
};

export class TsModuleResolver {
  constructor(
    private readonly files: ReadonlySet<string>,
    /** tsconfig gần nhất cho một file (có thể undefined). */
    private readonly configFor: (file: string) => TsPathConfig | undefined,
  ) {}

  resolve(fromFile: string, spec: string): string | undefined {
    if (spec.startsWith('.')) {
      return this.probe(posix.normalize(posix.join(posix.dirname(fromFile), spec)));
    }
    if (spec.startsWith('/')) return undefined;
    const config = this.configFor(fromFile);
    if (config) {
      for (const [pattern, targets] of config.paths) {
        const star = pattern.indexOf('*');
        let rest: string | undefined;
        if (star === -1) rest = pattern === spec ? '' : undefined;
        else {
          const pre = pattern.slice(0, star);
          const post = pattern.slice(star + 1);
          if (spec.startsWith(pre) && spec.endsWith(post) && spec.length >= pre.length + post.length) {
            rest = spec.slice(pre.length, spec.length - post.length);
          }
        }
        if (rest === undefined) continue;
        for (const t of targets) {
          const hit = this.probe(posix.normalize(t.replace('*', rest)));
          if (hit) return hit;
        }
      }
      if (config.baseUrl !== undefined) {
        const hit = this.probe(posix.normalize(posix.join(config.baseUrl, spec)));
        if (hit) return hit;
      }
    }
    return undefined;
  }

  private probe(base: string): string | undefined {
    const clean = base.replace(/^\.\//, '');
    if (clean.startsWith('..')) return undefined;
    if (this.files.has(clean)) return clean;
    const ext = posix.extname(clean);
    const swaps = JS_TO_TS[ext];
    if (swaps) {
      const stem = clean.slice(0, -ext.length);
      for (const e of swaps) if (this.files.has(stem + e)) return stem + e;
    }
    for (const e of TS_EXTS) if (this.files.has(clean + e)) return clean + e;
    for (const e of TS_EXTS) if (this.files.has(`${clean}/index${e}`)) return `${clean}/index${e}`;
    return undefined;
  }
}

/** Đọc JSON có comment và dấu phẩy thừa (tsconfig). */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i++;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/**
 * Phân giải module Python.
 *
 * Một file có thể import được bằng nhiều tên tùy thư mục gốc (sys.path). Ta đăng ký các tên:
 * - đường dẫn đầy đủ từ gốc repo;
 * - tên theo chuỗi package (các thư mục có __init__.py liên tiếp);
 * - đường dẫn tính từ thư mục có file đánh dấu gốc (pyproject.toml, setup.py, manage.py, ...) và từ `src/`.
 * Nhiều file cùng tên: chọn file gần file đang import nhất; vẫn hòa thì bỏ qua (không đoán).
 */
export class PyModuleResolver {
  private readonly byName = new Map<string, string[]>();
  private readonly files: ReadonlySet<string>;

  constructor(pyFiles: readonly string[], rootMarkers: readonly string[]) {
    this.files = new Set(pyFiles);
    const packages = new Set(pyFiles.filter((f) => /(^|\/)__init__\.pyi?$/.test(f)).map((f) => posix.dirname(f)));
    const roots = new Set<string>(['']);
    for (const m of rootMarkers) roots.add(posix.dirname(m) === '.' ? '' : posix.dirname(m));
    for (const f of pyFiles) {
      const parts = f.split('/');
      const i = parts.indexOf('src');
      if (i >= 0) roots.add(parts.slice(0, i + 1).join('/'));
    }
    for (const file of pyFiles) {
      const modParts = moduleParts(file);
      if (!modParts) continue;
      const names = new Set<string>();
      // Từ các thư mục gốc.
      for (const root of roots) {
        const rootParts = root === '' ? [] : root.split('/');
        if (rootParts.every((p, i) => modParts[i] === p) && modParts.length > rootParts.length) {
          names.add(modParts.slice(rootParts.length).join('.'));
        }
      }
      // Theo chuỗi package: đi lên khi thư mục cha còn là package.
      const dirParts = posix.dirname(file) === '.' ? [] : posix.dirname(file).split('/');
      let start = dirParts.length;
      while (start > 0 && packages.has(dirParts.slice(0, start).join('/'))) start--;
      names.add(modParts.slice(start).join('.'));
      for (const n of names) {
        const list = this.byName.get(n) ?? [];
        list.push(file);
        this.byName.set(n, list);
      }
    }
  }

  /** `source` như trong code: `a.b`, `.a`, `..`, ``. */
  resolve(fromFile: string, source: string): string | undefined {
    const level = /^\.*/.exec(source)?.[0].length ?? 0;
    const name = source.slice(level);
    if (level > 0) {
      let dir = posix.dirname(fromFile);
      for (let i = 1; i < level; i++) dir = posix.dirname(dir);
      const base = [dir === '.' ? '' : dir, ...name.split('.').filter(Boolean)].filter(Boolean).join('/');
      return this.probe(base);
    }
    const list = this.byName.get(name);
    if (!list || list.length === 0) return undefined;
    if (list.length === 1) return list[0];
    // Nhiều ứng viên: ưu tiên file chung thư mục cha dài nhất với file đang import.
    const score = (f: string) => commonPrefix(f.split('/'), fromFile.split('/'));
    const sorted = [...list].sort((a, b) => score(b) - score(a));
    const first = sorted[0];
    const second = sorted[1];
    if (first && second && score(first) === score(second)) return undefined;
    return first;
  }

  private probe(base: string): string | undefined {
    if (base === '') return this.files.has('__init__.py') ? '__init__.py' : undefined;
    for (const cand of [`${base}.py`, `${base}/__init__.py`, `${base}.pyi`, `${base}/__init__.pyi`]) {
      if (this.files.has(cand)) return cand;
    }
    return undefined;
  }
}

function moduleParts(file: string): string[] | undefined {
  const m = /^(.*?)(?:\/__init__)?\.pyi?$/.exec(file);
  if (!m) return undefined;
  if (m[1] === '' || m[1] === '__init__') return undefined;
  return (m[1] ?? '').split('/');
}

function commonPrefix(a: string[], b: string[]): number {
  let i = 0;
  while (i < a.length - 1 && i < b.length - 1 && a[i] === b[i]) i++;
  return i;
}
