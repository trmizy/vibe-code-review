import { readFile } from 'node:fs/promises';
import { L } from './l10n.js';
import { join, posix } from 'node:path';
import { fileId, folderId, type CodeEdge, type CodeNode } from './model.js';
import { ExtractContext, type LanguageAdapter } from './parse/adapter.js';
import type { FileFacts } from './parse/facts.js';
import { cppAdapter } from './parse/cpp.js';
import { dartAdapter } from './parse/dart.js';
import { csharpAdapter } from './parse/csharp.js';
import { goAdapter } from './parse/go.js';
import { javaAdapter } from './parse/java.js';
import { kotlinAdapter } from './parse/kotlin.js';
import { swiftAdapter } from './parse/swift.js';
import { phpAdapter } from './parse/php.js';
import { pythonAdapter } from './parse/python.js';
import { rubyAdapter } from './parse/ruby.js';
import { rustAdapter } from './parse/rust.js';
import { serverlessAdapter } from './parse/serverless.js';
import { prismaAdapter, sqlAdapter } from './parse/sql.js';
import { isTestFile, stripBom } from './parse/text.js';
import { ParserPool, type SyntaxNode } from './parse/treeSitter.js';
import { typescriptAdapter } from './parse/typescript.js';
import { parseJsonc, type TsPathConfig } from './resolve/modules.js';
import { resolveRepo, type FileUnit } from './resolve/resolver.js';
import { scanRepo, type ScanOptions, type SkippedEntry } from './scan/scanner.js';

export const DEFAULT_ADAPTERS: readonly LanguageAdapter[] = [typescriptAdapter, pythonAdapter, goAdapter, javaAdapter, kotlinAdapter, csharpAdapter, phpAdapter, rubyAdapter, rustAdapter, cppAdapter, dartAdapter, swiftAdapter, sqlAdapter, prismaAdapter, serverlessAdapter];

const TS_CONFIG_NAMES = ['tsconfig.json', 'jsconfig.json'];
const PY_ROOT_MARKERS = ['pyproject.toml', 'setup.py', 'setup.cfg', 'manage.py', 'requirements.txt', 'Pipfile'];
/** File manifest đánh dấu gốc một service/package: đoán theo tên không vượt qua ranh giới này (monorepo). */
const SERVICE_MARKERS = [
  'package.json', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Cargo.toml', 'composer.json', 'Gemfile',
  'pubspec.yaml', 'Package.swift', 'pyproject.toml', 'setup.py', 'requirements.txt',
];

export interface ParseProblem {
  file: string;
  /** `syntax`: file có lỗi cú pháp nhưng vẫn trích được phần đọc được. `crash`: adapter lỗi, bỏ file. */
  kind: 'syntax' | 'crash';
  message: string;
}

export interface FileIndex {
  nodes: CodeNode[];
  /** Cạnh trong nội bộ file (ví dụ route decorator -> hàm xử lý). */
  edges: CodeEdge[];
  facts: FileFacts;
  language: string;
  problem?: ParseProblem;
  /** Từ khóa trong thân mỗi symbol (id -> từ cách nhau bởi dấu cách), để tìm theo nội dung code. */
  terms?: Record<string, string>;
}

export interface RepoIndex {
  nodes: CodeNode[];
  edges: CodeEdge[];
  files: string[];
  skipped: SkippedEntry[];
  problems: ParseProblem[];
  /** Từ khóa trong thân mỗi symbol, xem FileIndex.terms. */
  terms: Record<string, string>;
  durationMs: number;
}

export interface IndexerOptions {
  adapters?: readonly LanguageAdapter[];
  /** Thư mục chứa tree-sitter.wasm và grammar. Mặc định: trong node_modules. */
  wasmDir?: string;
  maxFileSize?: ScanOptions['maxFileSize'];
}

/** Trạng thái để cập nhật từng file sau lần quét đầu (giai đoạn 3: quét lại file vừa lưu). */
export interface RepoState {
  root: string;
  files: Map<string, FileIndex>;
  /** Kích thước và thời gian sửa lúc đọc, để quét lại chỉ những file đã đổi. */
  meta: Map<string, { size: number; mtimeMs: number }>;
  skipped: SkippedEntry[];
  tsConfigs: Map<string, TsPathConfig>;
  pyRootMarkers: string[];
  /** Thư mục gốc của từng service/package (có file manifest), `''` là gốc repo. */
  serviceRoots: string[];
}

function serviceRootsOf(markers: readonly string[]): string[] {
  const dirs = markers.filter((m) => SERVICE_MARKERS.includes(posix.basename(m))).map((m) => {
    const d = posix.dirname(m);
    return d === '.' ? '' : d;
  });
  return [...new Set(dirs)];
}

function countLines(text: string): number {
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.endsWith('\n') ? n - 1 : n;
}

export class Indexer {
  private readonly adapters: readonly LanguageAdapter[];
  private readonly byExt = new Map<string, LanguageAdapter>();
  private readonly byName = new Map<string, LanguageAdapter>();
  private readonly pool: ParserPool;

  constructor(options: IndexerOptions = {}) {
    this.adapters = options.adapters ?? DEFAULT_ADAPTERS;
    for (const a of this.adapters) {
      for (const ext of a.extensions) this.byExt.set(ext, a);
      for (const name of a.fileNames ?? []) this.byName.set(name, a);
    }
    this.pool = new ParserPool(options.wasmDir);
  }

  /** Đuôi file (`.ts`) và tên file cụ thể (`serverless.yml`) mà một adapter nhận. */
  get extensions(): ReadonlySet<string> {
    return new Set([...this.byExt.keys(), ...this.byName.keys()]);
  }

  adapterFor(path: string): LanguageAdapter | undefined {
    const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
    const named = this.byName.get(base);
    if (named) return named;
    const dot = base.lastIndexOf('.');
    return dot < 0 ? undefined : this.byExt.get(base.slice(dot));
  }

  /** Parse một file. Không bao giờ ném lỗi: lỗi được trả về trong `problem`. */
  async indexFile(path: string, content: string): Promise<FileIndex> {
    const isTest = isTestFile(path);
    const adapter = this.adapterFor(path);
    const language = adapter?.id ?? 'unknown';
    const ctx = new ExtractContext(path, fileId(path), isTest, language);
    const dir = posix.dirname(path);
    const source = stripBom(content);
    const fileNode: CodeNode = {
      id: fileId(path),
      kind: 'file',
      name: posix.basename(path),
      qualifiedName: path,
      file: path,
      startLine: 1,
      endLine: countLines(source),
      isTest,
      ...(dir !== '.' ? { parentId: folderId(dir) } : {}),
    };
    const done = (problem?: ParseProblem): FileIndex => {
      const terms = bodyTerms(source, ctx.nodes);
      return {
        nodes: [fileNode, ...ctx.nodes],
        edges: ctx.edges,
        facts: ctx.facts,
        language,
        ...(problem ? { problem } : {}),
        ...(Object.keys(terms).length > 0 ? { terms } : {}),
      };
    };
    if (!adapter) return done();
    if (adapter.extractText) {
      try {
        adapter.extractText(source, ctx);
        return done();
      } catch (err) {
        return { nodes: [fileNode], edges: [], facts: ctx.facts, language, problem: crash(path, err) };
      }
    }
    if (!adapter.grammarFor || !adapter.extract) return done();
    let tree;
    try {
      const prepared = adapter.prepareSource?.(source, path);
      const input = prepared !== undefined && prepared.length === source.length ? prepared : source;
      tree = await this.pool.parse(adapter.grammarFor(path), input);
      adapter.extract(tree.rootNode, ctx);
      return done(tree.rootNode.hasError ? { file: path, kind: 'syntax', message: describeSyntaxError(tree.rootNode) } : undefined);
    } catch (err) {
      const fresh = new ExtractContext(path, fileId(path), isTest, language);
      return { nodes: [fileNode], edges: [], facts: fresh.facts, language, problem: crash(path, err) };
    } finally {
      tree?.delete();
    }
  }

  /** Quét cả repo và trả về trạng thái để cập nhật từng file về sau. */
  async scan(root: string, options: Pick<IndexerOptions, 'maxFileSize'> & { previous?: RepoState } = {}): Promise<RepoState> {
    const prev = options.previous;
    const scan = await scanRepo(root, {
      extensions: this.extensions,
      markerNames: new Set([...TS_CONFIG_NAMES, ...PY_ROOT_MARKERS, ...SERVICE_MARKERS]),
      ...(options.maxFileSize !== undefined ? { maxFileSize: options.maxFileSize } : {}),
      ...(prev
        ? {
            reuse: (path: string, size: number, mtimeMs: number) => {
              const m = prev.meta.get(path);
              return !!m && m.size === size && m.mtimeMs === mtimeMs && prev.files.has(path);
            },
          }
        : {}),
    });
    const files = new Map<string, FileIndex>();
    const meta = new Map<string, { size: number; mtimeMs: number }>();
    for (const file of scan.files) {
      const reused = file.reused ? prev?.files.get(file.path) : undefined;
      files.set(file.path, reused ?? (await this.indexFile(file.path, file.content)));
      meta.set(file.path, { size: file.size, mtimeMs: file.mtimeMs });
    }
    const tsConfigs = await loadTsConfigs(root, scan.markers.filter((m) => TS_CONFIG_NAMES.includes(posix.basename(m))));
    return {
      root,
      files,
      meta,
      skipped: scan.skipped,
      tsConfigs,
      pyRootMarkers: scan.markers.filter((m) => PY_ROOT_MARKERS.includes(posix.basename(m))),
      serviceRoots: serviceRootsOf(scan.markers),
    };
  }

  async indexRepo(root: string, options: Pick<IndexerOptions, 'maxFileSize'> = {}): Promise<RepoIndex> {
    const started = performance.now();
    const state = await this.scan(root, options);
    return { ...buildIndex(state), durationMs: performance.now() - started };
  }

  dispose(): void {
    this.pool.dispose();
  }
}

/** Gộp các file đã parse thành đồ thị: thêm folder, nối liên kết, tạo bảng DB. */
export function buildIndex(state: RepoState): Omit<RepoIndex, 'durationMs'> {
  const units: FileUnit[] = [];
  const nodes: CodeNode[] = [];
  const edges: CodeEdge[] = [];
  const problems: ParseProblem[] = [];
  const terms: Record<string, string> = {};
  const folders = new Set<string>();
  const paths = [...state.files.keys()].sort();
  for (const path of paths) {
    const result = state.files.get(path);
    if (!result) continue;
    units.push({ path, language: result.language, nodes: result.nodes, facts: result.facts });
    edges.push(...result.edges);
    if (result.problem) problems.push(result.problem);
    if (result.terms) Object.assign(terms, result.terms);
    let dir = posix.dirname(path);
    while (dir !== '.' && !folders.has(dir)) {
      folders.add(dir);
      dir = posix.dirname(dir);
    }
  }
  const folderNodes: CodeNode[] = [...folders].sort().map((dir) => {
    const parent = posix.dirname(dir);
    return {
      id: folderId(dir),
      kind: 'folder',
      name: posix.basename(dir),
      qualifiedName: dir,
      file: dir,
      startLine: 0,
      endLine: 0,
      isTest: isTestFile(`${dir}/`),
      ...(parent !== '.' ? { parentId: folderId(parent) } : {}),
    };
  });
  const configCache = new Map<string, TsPathConfig | undefined>();
  const tsConfigFor = (file: string): TsPathConfig | undefined => {
    let dir = posix.dirname(file);
    const visited: string[] = [];
    for (;;) {
      const key = dir === '.' ? '' : dir;
      if (configCache.has(key)) {
        const hit = configCache.get(key);
        for (const v of visited) configCache.set(v, hit);
        return hit;
      }
      visited.push(key);
      const config = state.tsConfigs.get(key);
      if (config) {
        for (const v of visited) configCache.set(v, config);
        return config;
      }
      if (key === '') break;
      dir = posix.dirname(dir);
    }
    for (const v of visited) configCache.set(v, undefined);
    return undefined;
  };
  const resolved = resolveRepo(units, { tsConfigFor, pyRootMarkers: state.pyRootMarkers, serviceRoots: state.serviceRoots });
  for (const u of resolved.units) nodes.push(...u.nodes);
  // Cạnh adapter tạo sẵn (ví dụ handles của route Python) đổi theo id route đã ghép tiền tố.
  const renamed = resolved.renamed;
  const localEdges = renamed.size === 0 ? edges : edges.map((e) => ({ ...e, from: renamed.get(e.from) ?? e.from, to: renamed.get(e.to) ?? e.to }));
  const outTerms = renamed.size === 0 ? terms : Object.fromEntries(Object.entries(terms).map(([id, t]) => [renamed.get(id) ?? id, t]));
  return {
    nodes: [...folderNodes, ...nodes, ...resolved.tables],
    edges: [...localEdges, ...resolved.edges],
    files: paths,
    skipped: state.skipped,
    problems,
    terms: outTerms,
  };
}

const MAX_TERMS_PER_NODE = 150;
const TERM_RE = /[A-Za-z_\u00C0-\u1EF9][A-Za-z0-9_\u00C0-\u1EF9]{2,}/g;
const TERM_STOP = new Set(['const', 'let', 'var', 'return', 'function', 'async', 'await', 'this', 'self', 'def', 'class', 'import', 'from', 'export', 'default', 'new', 'true', 'false', 'null', 'None', 'True', 'False', 'undefined', 'if', 'else', 'for', 'while', 'pass', 'the', 'and', 'not']);

/** Từ (định danh, chữ trong chuỗi/comment) trong thân mỗi symbol, bỏ trùng, giới hạn số lượng. */
function bodyTerms(source: string, nodes: readonly CodeNode[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (nodes.length === 0) return out;
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
  for (const node of nodes) {
    if (node.kind !== 'function' && node.kind !== 'method' && node.kind !== 'class' && node.kind !== 'route') continue;
    const from = lineStarts[node.startLine - 1] ?? 0;
    const to = lineStarts[node.endLine] ?? source.length;
    const seen = new Set<string>();
    for (const m of source.slice(from, to).matchAll(TERM_RE)) {
      const w = m[0];
      if (TERM_STOP.has(w) || w === node.name) continue;
      seen.add(w);
      if (seen.size >= MAX_TERMS_PER_NODE) break;
    }
    if (seen.size > 0) out[node.id] = [...seen].join(' ');
  }
  return out;
}

async function loadTsConfigs(root: string, configPaths: string[]): Promise<Map<string, TsPathConfig>> {
  const out = new Map<string, TsPathConfig>();
  for (const path of configPaths) {
    const dir = posix.dirname(path) === '.' ? '' : posix.dirname(path);
    if (out.has(dir) && posix.basename(path) === 'jsconfig.json') continue;
    const options = await readCompilerOptions(root, path, 0);
    if (!options) continue;
    const config: TsPathConfig = { dir, paths: [] };
    const baseDir = options.baseUrl !== undefined ? posix.normalize(posix.join(options.configDir, options.baseUrl)) : undefined;
    if (baseDir !== undefined) config.baseUrl = baseDir === '.' ? '' : baseDir;
    const pathsBase = baseDir ?? options.pathsDir ?? options.configDir;
    for (const [pattern, targets] of Object.entries(options.paths ?? {})) {
      if (!Array.isArray(targets)) continue;
      config.paths.push([pattern, targets.filter((t): t is string => typeof t === 'string').map((t) => posix.normalize(posix.join(pathsBase, t)))]);
    }
    out.set(dir, config);
  }
  return out;
}

interface CompilerOptions {
  configDir: string;
  baseUrl?: string;
  paths?: Record<string, unknown>;
  pathsDir?: string;
}

async function readCompilerOptions(root: string, path: string, depth: number): Promise<CompilerOptions | undefined> {
  if (depth > 3) return undefined;
  let json: { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
  try {
    json = parseJsonc(await readFile(join(root, path), 'utf8')) as typeof json;
  } catch {
    return undefined;
  }
  const configDir = posix.dirname(path);
  let inherited: CompilerOptions | undefined;
  if (typeof json.extends === 'string' && json.extends.startsWith('.')) {
    let parent = posix.normalize(posix.join(configDir, json.extends));
    if (!parent.endsWith('.json')) parent += '.json';
    if (!parent.startsWith('..')) inherited = await readCompilerOptions(root, parent, depth + 1);
  }
  const co = json.compilerOptions ?? {};
  const result: CompilerOptions = { configDir };
  if (typeof co.baseUrl === 'string') result.baseUrl = co.baseUrl;
  else if (inherited?.baseUrl !== undefined) {
    result.baseUrl = posix.relative(configDir, posix.join(inherited.configDir, inherited.baseUrl)) || '.';
  }
  if (co.paths && typeof co.paths === 'object') {
    result.paths = co.paths as Record<string, unknown>;
  } else if (inherited?.paths) {
    result.paths = inherited.paths;
    // paths kế thừa tính theo baseUrl/thư mục của file cha
    result.pathsDir = inherited.baseUrl !== undefined ? posix.join(inherited.configDir, inherited.baseUrl) : inherited.configDir;
  }
  return result;
}

const STATE_VERSION = 3;

/** Ghi trạng thái ra JSON để cache (trong storage của extension, không ghi vào repo). */
export function serializeState(state: RepoState, toolVersion: string): string {
  return JSON.stringify({
    v: STATE_VERSION,
    tool: toolVersion,
    root: state.root,
    files: [...state.files.entries()],
    meta: [...state.meta.entries()],
    skipped: state.skipped,
    tsConfigs: [...state.tsConfigs.entries()],
    pyRootMarkers: state.pyRootMarkers,
    serviceRoots: state.serviceRoots,
  });
}

/** Đọc cache; sai phiên bản hoặc hỏng thì trả về undefined (quét lại từ đầu). */
export function deserializeState(text: string, toolVersion: string): RepoState | undefined {
  try {
    const raw = JSON.parse(text) as {
      v?: number;
      tool?: string;
      root: string;
      files: [string, FileIndex][];
      meta: [string, { size: number; mtimeMs: number }][];
      skipped: SkippedEntry[];
      tsConfigs: [string, TsPathConfig][];
      pyRootMarkers: string[];
      serviceRoots?: string[];
    };
    if (raw.v !== STATE_VERSION || raw.tool !== toolVersion) return undefined;
    return {
      root: raw.root,
      files: new Map(raw.files),
      meta: new Map(raw.meta),
      skipped: raw.skipped,
      tsConfigs: new Map(raw.tsConfigs),
      pyRootMarkers: raw.pyRootMarkers,
      serviceRoots: raw.serviceRoots ?? [],
    };
  } catch {
    return undefined;
  }
}

function crash(file: string, err: unknown): ParseProblem {
  return { file, kind: 'crash', message: err instanceof Error ? err.message : String(err) };
}

function describeSyntaxError(root: SyntaxNode): string {
  const stack = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!n) continue;
    if (n.isError || n.isMissing) return L(`Lỗi cú pháp gần dòng ${n.startPosition.row + 1}`, `Syntax error near line ${n.startPosition.row + 1}`);
    for (let i = n.childCount - 1; i >= 0; i--) {
      const c = n.child(i);
      if (c?.hasError || c?.isMissing || c?.isError) stack.push(c);
    }
  }
  return L('Lỗi cú pháp', 'Syntax error');
}
