import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import * as TreeSitterNs from '@vscode/tree-sitter-wasm';

/**
 * @vscode/tree-sitter-wasm là bản build UMD của web-tree-sitter kèm grammar WASM (bản VS Code dùng).
 * Khi nạp từ ESM thuần, Node chỉ thấy `default`; khi esbuild bundle sang CJS thì có cả hai.
 */
const TreeSitter: typeof TreeSitterNs =
  (TreeSitterNs as unknown as { default?: typeof TreeSitterNs }).default ?? TreeSitterNs;

export type SyntaxNode = TreeSitterNs.Node;
export type SyntaxTree = TreeSitterNs.Tree;

/** Thư mục chứa tree-sitter.wasm và các grammar khi chạy trực tiếp từ node_modules. */
export function defaultWasmDir(): string {
  const req = typeof require === 'function' ? require : createRequire(import.meta.url);
  return dirname(req.resolve('@vscode/tree-sitter-wasm'));
}

let initPromise: Promise<void> | undefined;
const languages = new Map<string, Promise<TreeSitterNs.Language>>();

/** Một bộ parser cho mỗi file grammar, dùng lại giữa các lần parse. */
export class ParserPool {
  private readonly parsers = new Map<string, TreeSitterNs.Parser>();

  constructor(private readonly wasmDir: string = defaultWasmDir()) {}

  async parse(grammarFile: string, source: string): Promise<SyntaxTree> {
    const parser = await this.parserFor(grammarFile);
    const tree = parser.parse(source);
    if (!tree) throw new Error(`tree-sitter không trả về cây cho grammar ${grammarFile}`);
    return tree;
  }

  private async parserFor(grammarFile: string): Promise<TreeSitterNs.Parser> {
    const cached = this.parsers.get(grammarFile);
    if (cached) return cached;
    const wasmDir = this.wasmDir;
    initPromise ??= TreeSitter.Parser.init({ locateFile: (file: string) => join(wasmDir, file) });
    await initPromise;
    const key = join(wasmDir, grammarFile);
    let lang = languages.get(key);
    if (!lang) {
      lang = TreeSitter.Language.load(key);
      languages.set(key, lang);
    }
    const parser = new TreeSitter.Parser();
    parser.setLanguage(await lang);
    this.parsers.set(grammarFile, parser);
    return parser;
  }

  dispose(): void {
    for (const p of this.parsers.values()) p.delete();
    this.parsers.clear();
  }
}
