import { symbolId, type CodeEdge, type CodeNode, type EdgeKind, type NodeKind } from '../model.js';
import { emptyFacts, type DbAccessFact, type FileFacts, type Ref, type RefRole } from './facts.js';
import type { SyntaxNode } from './treeSitter.js';

/** Thêm một ngôn ngữ = viết một adapter. */
export interface LanguageAdapter {
  readonly id: string;
  /** Đuôi file, viết thường, có dấu chấm: `.ts`. */
  readonly extensions: readonly string[];
  /** Tên file cụ thể (viết thường) thay cho đuôi, ví dụ `serverless.yml`: không lập chỉ mục mọi file YAML. */
  readonly fileNames?: readonly string[];
  /** Tên file grammar WASM cho file này (adapter dùng tree-sitter). */
  grammarFor?(path: string): string;
  /**
   * Sửa văn bản trước khi đưa vào parser (vá lỗi grammar). Phải giữ nguyên độ dài và ký xuống dòng;
   * nếu không, indexer bỏ qua kết quả và parse văn bản gốc.
   */
  prepareSource?(source: string, path: string): string;
  /** Duyệt cây cú pháp và đưa node/cạnh/facts vào ctx. */
  extract?(root: SyntaxNode, ctx: ExtractContext): void;
  /** Adapter không cần tree-sitter (ví dụ schema .sql, .prisma): đọc thẳng văn bản. */
  extractText?(source: string, ctx: ExtractContext): void;
}

export interface SymbolInput {
  kind: Exclude<NodeKind, 'folder' | 'file' | 'table'>;
  name: string;
  qualifiedName: string;
  /** Node cú pháp đầu và cuối của vùng (có thể là cùng một node). */
  from: SyntaxNode;
  to?: SyntaxNode;
  parentId: string;
  doc?: string | undefined;
}

/** Dòng (từ 1) mà node bắt đầu. */
export function startLineOf(node: SyntaxNode): number {
  return node.startPosition.row + 1;
}

/** Dòng (từ 1) mà node kết thúc; node kết thúc ở cột 0 thì thuộc dòng trước. */
export function endLineOf(node: SyntaxNode): number {
  const { row, column } = node.endPosition;
  return column === 0 && row > node.startPosition.row ? row : row + 1;
}

/** Thu thập kết quả của một file. Tự xử lý trùng id bằng hậu tố `~2`, `~3`. */
export class ExtractContext {
  readonly nodes: CodeNode[] = [];
  readonly edges: CodeEdge[] = [];
  readonly facts: FileFacts;
  private readonly seen = new Map<string, number>();

  constructor(
    readonly file: string,
    readonly fileNodeId: string,
    readonly isTest: boolean,
    language = 'unknown',
  ) {
    this.facts = emptyFacts(language);
  }

  addRef(from: string, ref: Ref, role: RefRole, at: SyntaxNode): void {
    this.facts.refs.push({ from, ref, role, line: startLineOf(at) });
  }

  addDb(from: string, access: DbAccessFact['access'], target: DbAccessFact['target'], at: SyntaxNode): void {
    this.facts.db.push({ from, access, target, line: startLineOf(at) });
  }

  addSymbol(input: SymbolInput): string {
    let qualifiedName = input.qualifiedName;
    const baseId = symbolId(input.kind, this.file, qualifiedName);
    const count = (this.seen.get(baseId) ?? 0) + 1;
    this.seen.set(baseId, count);
    if (count > 1) qualifiedName = `${qualifiedName}~${count}`;
    const id = symbolId(input.kind, this.file, qualifiedName);
    const node: CodeNode = {
      id,
      kind: input.kind,
      name: input.name,
      qualifiedName,
      file: this.file,
      startLine: startLineOf(input.from),
      endLine: endLineOf(input.to ?? input.from),
      parentId: input.parentId,
      isTest: this.isTest,
      ...(input.doc !== undefined ? { doc: input.doc } : {}),
    };
    this.nodes.push(node);
    return id;
  }

  addEdge(from: string, to: string, kind: EdgeKind, evidenceNode: SyntaxNode): void {
    this.edges.push({
      from,
      to,
      kind,
      confidence: 'certain',
      evidence: { file: this.file, line: startLineOf(evidenceNode) },
    });
  }
}

/**
 * Vị trí giả cho adapter đọc văn bản (YAML, schema): chỉ có số dòng, đủ cho addSymbol/addRef.
 * Không dùng để duyệt cây.
 */
export function lineSpan(startLine: number, endLine = startLine): SyntaxNode {
  return { startPosition: { row: startLine - 1, column: 0 }, endPosition: { row: endLine - 1, column: 1 } } as unknown as SyntaxNode;
}

/** Duyệt các con có tên (bỏ null). */
export function namedChildren(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((c): c is SyntaxNode => c !== null);
}

/** Lấy giá trị của một literal chuỗi đơn giản (không nội suy). */
export function stringLiteralValue(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'string') {
    const text = node.text;
    // JS: 'x' "x"; Python: "x", 'x', r"x", f"x" (f-string có nội suy thì bỏ).
    const m = /^([rRuUbB]{0,2})("""|'''|"|')([\s\S]*)\2$/.exec(text);
    if (m) return m[3];
    return undefined;
  }
  if (node.type === 'template_string') {
    if (namedChildren(node).some((c) => c.type === 'template_substitution')) return undefined;
    return node.text.slice(1, -1);
  }
  return undefined;
}
