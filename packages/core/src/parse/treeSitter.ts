import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

/**
 * Grammar không có trong @vscode/tree-sitter-wasm (Kotlin, Dart) lấy từ gói tree-sitter-wasms.
 * Bản đóng gói (extension, CLI) chép mọi grammar vào cùng một thư mục nên không cần tới chỗ này.
 */
export const EXTRA_GRAMMARS: readonly string[] = ['tree-sitter-kotlin.wasm', 'tree-sitter-dart.wasm'];

export function extraWasmDir(): string | undefined {
  try {
    const req = typeof require === 'function' ? require : createRequire(import.meta.url);
    return join(dirname(req.resolve('tree-sitter-wasms/package.json')), 'out');
  } catch {
    return undefined;
  }
}

/** Grammar dựng riêng, để trong repo (packages/core/grammars): Swift. */
export const VENDORED_GRAMMARS: readonly string[] = ['tree-sitter-swift.wasm'];

export function vendoredWasmDir(): string | undefined {
  try {
    return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'grammars');
  } catch {
    return undefined;
  }
}

function grammarPath(wasmDir: string, grammarFile: string): string {
  const own = join(wasmDir, grammarFile);
  if (existsSync(own)) return own;
  const dir = EXTRA_GRAMMARS.includes(grammarFile) ? extraWasmDir() : VENDORED_GRAMMARS.includes(grammarFile) ? vendoredWasmDir() : undefined;
  return dir ? join(dir, grammarFile) : own;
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
    const key = grammarPath(wasmDir, grammarFile);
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
