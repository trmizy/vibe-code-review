/**
 * Tiện ích dùng chung cho các adapter ngôn ngữ "kiểu C" (Go, Java, C#, PHP, Rust, C/C++) và Ruby.
 * Mỗi grammar đặt tên node khác nhau; các hàm ở đây chỉ dựa vào những điểm chung (comment, literal chuỗi).
 */
import { namedChildren } from './adapter.js';
import { cleanJsComment } from './text.js';
import type { SyntaxNode } from './treeSitter.js';

const COMMENT_TYPES = new Set(['comment', 'line_comment', 'block_comment', 'doc_comment', 'documentation_comment', 'multiline_comment']);

/**
 * Comment doc ngay trên node: chuỗi `//`, `///`, `#` liền nhau, hoặc một khối `/** ... *\/` (cũng nhận `/* *\/` thường
 * khi `anyBlock`). Comment cuối dòng của câu lệnh trước không tính.
 */
export function docBefore(anchor: SyntaxNode, options: { hash?: boolean; anyBlock?: boolean } = {}): string | undefined {
  const comments: string[] = [];
  let expectedRow = anchor.startPosition.row;
  let cur = anchor.previousNamedSibling;
  while (cur && (COMMENT_TYPES.has(cur.type) || cur.type === 'attribute_item' || cur.type === 'attribute_list' || cur.type === 'annotation' || cur.type === 'marker_annotation')) {
    // Bỏ qua annotation/attribute nằm giữa comment và khai báo (Java `@Override`, Rust `#[derive]`, C# `[HttpGet]`).
    if (!COMMENT_TYPES.has(cur.type)) {
      expectedRow = cur.startPosition.row;
      cur = cur.previousNamedSibling;
      continue;
    }
    if (cur.endPosition.row !== expectedRow - 1 && cur.endPosition.row !== expectedRow) break;
    const before = cur.previousSibling;
    if (before && before.endPosition.row === cur.startPosition.row && !COMMENT_TYPES.has(before.type)) break;
    const text = cur.text;
    if (text.startsWith('/*')) {
      if (comments.length > 0) break;
      if (!text.startsWith('/**') && !options.anyBlock) break;
      comments.unshift(text);
      break;
    }
    comments.unshift(text);
    expectedRow = cur.startPosition.row;
    cur = cur.previousNamedSibling;
  }
  if (comments.length === 0) return undefined;
  if (options.hash || comments[0]?.startsWith('#')) return cleanHashComment(comments.join('\n'));
  return cleanJsComment(comments.map((c) => c.replace(/^\/\/[/!]/, '//')).join('\n'));
}

export function cleanHashComment(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/).map((l) => l.replace(/^\s*#\s?/, '').trimEnd());
  while (lines.length > 0 && lines[0]?.trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop();
  return lines.length > 0 ? lines.join('\n') : undefined;
}

/** Node con mang nội dung chuỗi trong các grammar. */
const CONTENT_TYPES = new Set([
  'string_content',
  'string_fragment',
  'interpreted_string_literal_content',
  'raw_string_literal_content',
  'escape_sequence',
  'string_literal_content',
  'character_literal_content',
]);
/** Node con là phần nội suy: chuỗi không còn là hằng. */
const INTERPOLATION_TYPES = new Set(['interpolation', 'interpolated_identifier', 'interpolated_expression', 'string_interpolation', 'template_substitution', 'variable_name', 'simple_variable', 'interpolated_string_expression']);
const STRING_TYPES = new Set([
  'string',
  'string_literal',
  'interpreted_string_literal',
  'raw_string_literal',
  'encapsed_string',
  'verbatim_string_literal',
  'raw_string',
  'character_literal',
  'string_value',
]);

export function isStringNode(node: SyntaxNode | null | undefined): boolean {
  return !!node && STRING_TYPES.has(node.type);
}

/** Giá trị của literal chuỗi không nội suy, ở mọi grammar hỗ trợ. */
export function literalString(node: SyntaxNode | null | undefined): string | undefined {
  if (!node || !STRING_TYPES.has(node.type)) return undefined;
  const kids = namedChildren(node);
  if (kids.some((k) => INTERPOLATION_TYPES.has(k.type))) return undefined;
  const parts = kids.filter((k) => CONTENT_TYPES.has(k.type));
  if (parts.length > 0) return parts.map((k) => (k.type === 'escape_sequence' ? unescape(k.text) : k.text)).join('');
  // Grammar không tách nội dung: bỏ tiền tố (r, b, @, $) và cặp dấu nháy.
  const m = /^[a-zA-Z@$]*("""|'''|"|'|`)([\s\S]*)\1$/.exec(node.text);
  if (m) return m[2];
  const raw = /^r(#*)"([\s\S]*)"\1$/.exec(node.text);
  return raw?.[2];
}

function unescape(seq: string): string {
  switch (seq) {
    case '\\n':
      return '\n';
    case '\\t':
      return '\t';
    default:
      return seq.slice(1);
  }
}

/**
 * Chuỗi có nội suy thành mẫu đường dẫn: phần nội suy thành `:p`. `prefixUnknown` khi chuỗi bắt đầu bằng nội suy.
 * `placeholders` là các mẫu kiểu printf (`%s`, `%d`, `{}`) cũng được coi là nội suy.
 */
export function templatePath(text: string, interpolation: RegExp): { path: string; prefixUnknown: boolean } | undefined {
  const leading = new RegExp(`^(?:${interpolation.source})`);
  const prefixUnknown = leading.test(text);
  let path = text.replace(leading, '').replace(new RegExp(interpolation.source, 'g'), ':p');
  if (!prefixUnknown) path = path.replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, '');
  if (!path.startsWith('/')) return undefined;
  return { path, prefixUnknown };
}

/** Tên cuối của tên có tiền tố (`a.b.C`, `a::b::C`, `\\A\\B\\C`). */
export function lastSegment(name: string): string {
  const parts = name.split(/::|\\|\.|\//).filter(Boolean);
  return parts[parts.length - 1] ?? name;
}
