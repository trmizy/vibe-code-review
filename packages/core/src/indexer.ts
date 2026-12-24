import { posix } from 'node:path';
import { fileId, folderId, type CodeEdge, type CodeNode } from './model.js';
import { ExtractContext, type LanguageAdapter } from './parse/adapter.js';
import { pythonAdapter } from './parse/python.js';
import { isTestFile, stripBom } from './parse/text.js';
import { ParserPool } from './parse/treeSitter.js';
import { typescriptAdapter } from './parse/typescript.js';
import { scanRepo, type ScanOptions, type SkippedEntry } from './scan/scanner.js';

export const DEFAULT_ADAPTERS: readonly LanguageAdapter[] = [typescriptAdapter, pythonAdapter];

export interface ParseProblem {
  file: string;
  /** `syntax`: file có lỗi cú pháp nhưng vẫn trích được phần đọc được. `crash`: adapter lỗi, bỏ file. */
  kind: 'syntax' | 'crash';
  message: string;
}

export interface FileIndex {
  nodes: CodeNode[];
  edges: CodeEdge[];
  problem?: ParseProblem;
}

export interface RepoIndex {
  nodes: CodeNode[];
  edges: CodeEdge[];
  files: string[];
  skipped: SkippedEntry[];
  problems: ParseProblem[];
  durationMs: number;
}

export interface IndexerOptions {
  adapters?: readonly LanguageAdapter[];
  /** Thư mục chứa tree-sitter.wasm và grammar. Mặc định: trong node_modules. */
  wasmDir?: string;
  maxFileSize?: ScanOptions['maxFileSize'];
}

function countLines(text: string): number {
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.endsWith('\n') ? n - 1 : n;
}

export class Indexer {
  private readonly adapters: readonly LanguageAdapter[];
  private readonly byExt = new Map<string, LanguageAdapter>();
  private readonly pool: ParserPool;

  constructor(options: IndexerOptions = {}) {
    this.adapters = options.adapters ?? DEFAULT_ADAPTERS;
    for (const a of this.adapters) for (const ext of a.extensions) this.byExt.set(ext, a);
    this.pool = new ParserPool(options.wasmDir);
  }

  get extensions(): ReadonlySet<string> {
    return new Set(this.byExt.keys());
  }

  adapterFor(path: string): LanguageAdapter | undefined {
    const dot = path.lastIndexOf('.');
    return dot < 0 ? undefined : this.byExt.get(path.slice(dot).toLowerCase());
  }

  /** Parse một file. Không bao giờ ném lỗi: lỗi được trả về trong `problem`. */
  async indexFile(path: string, content: string): Promise<FileIndex> {
    const isTest = isTestFile(path);
    const ctx = new ExtractContext(path, fileId(path), isTest);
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
    const adapter = this.adapterFor(path);
    if (!adapter) return { nodes: [fileNode], edges: [] };
    let tree;
    try {
      tree = await this.pool.parse(adapter.grammarFor(path), source);
      adapter.extract(tree.rootNode, ctx);
      const result: FileIndex = { nodes: [fileNode, ...ctx.nodes], edges: ctx.edges };
      if (tree.rootNode.hasError) {
        result.problem = { file: path, kind: 'syntax', message: describeSyntaxError(tree.rootNode) };
      }
      return result;
    } catch (err) {
      return {
        nodes: [fileNode],
        edges: [],
        problem: { file: path, kind: 'crash', message: err instanceof Error ? err.message : String(err) },
      };
    } finally {
      tree?.delete();
    }
  }

  async indexRepo(root: string, options: Pick<IndexerOptions, 'maxFileSize'> = {}): Promise<RepoIndex> {
    const started = performance.now();
    const scan = await scanRepo(root, {
      extensions: this.extensions,
      ...(options.maxFileSize !== undefined ? { maxFileSize: options.maxFileSize } : {}),
    });
    const nodes: CodeNode[] = [];
    const edges: CodeEdge[] = [];
    const problems: ParseProblem[] = [];
    const folders = new Set<string>();
    for (const file of scan.files) {
      const result = await this.indexFile(file.path, file.content);
      nodes.push(...result.nodes);
      edges.push(...result.edges);
      if (result.problem) problems.push(result.problem);
      let dir = posix.dirname(file.path);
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
    return {
      nodes: [...folderNodes, ...nodes],
      edges,
      files: scan.files.map((f) => f.path),
      skipped: scan.skipped,
      problems,
      durationMs: performance.now() - started,
    };
  }

  dispose(): void {
    this.pool.dispose();
  }
}

function describeSyntaxError(root: import('./parse/treeSitter.js').SyntaxNode): string {
  const stack = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!n) continue;
    if (n.isError || n.isMissing) {
      return `Lỗi cú pháp gần dòng ${n.startPosition.row + 1}`;
    }
    for (let i = n.childCount - 1; i >= 0; i--) {
      const c = n.child(i);
      if (c?.hasError || c?.isMissing || c?.isError) stack.push(c);
    }
  }
  return 'Lỗi cú pháp';
}
