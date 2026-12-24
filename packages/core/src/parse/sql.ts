import type { ExtractContext, LanguageAdapter } from './adapter.js';
import type { TableDefFact } from './facts.js';

/**
 * Nhận diện SQL trong chuỗi và đọc schema (.sql, .prisma).
 *
 * Chống nhầm câu tiếng Anh ("update from the server", "Delete from cart"):
 * - chuỗi phải BẮT ĐẦU bằng từ khóa SQL và đúng cấu trúc (UPDATE x SET, DELETE FROM x, INSERT INTO x, SELECT ... FROM x);
 * - từ khóa viết HOA, hoặc chuỗi có thêm dấu hiệu SQL khác (WHERE, VALUES, =, $1, ?, %s, :param);
 * - bước nối chỉ tạo cạnh tới bảng đã được định nghĩa trong schema.
 */

const IDENT = String.raw`(?:[\`"\[]?[A-Za-z_][\w$]*[\`"\]]?\.)?[\`"\[]?([A-Za-z_][\w$]*)[\`"\]]?`;
const START = /^\s*\(?\s*(with|select|insert|update|delete|merge|replace)\b/i;
const EXTRA_SIGNAL = /\b(where|values|set|join|group\s+by|order\s+by|limit|returning|on\s+conflict)\b|=|\$\d|\?|%s|:\w+|\*/i;

export interface SqlTables {
  reads: string[];
  writes: string[];
}

function collect(re: RegExp, text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(re)) if (m[1]) out.push(m[1]);
  return out;
}

/** Trả về bảng được đọc/ghi nếu chuỗi trông như một câu SQL; ngược lại undefined. */
export function sqlTablesInString(text: string): SqlTables | undefined {
  const start = START.exec(text);
  if (!start?.[1]) return undefined;
  const keyword = start[1];
  const upper = keyword === keyword.toUpperCase();
  if (!upper && !EXTRA_SIGNAL.test(text.slice(start[0].length))) return undefined;

  const writes = [
    ...collect(new RegExp(String.raw`\binsert\s+(?:or\s+\w+\s+)?into\s+${IDENT}`, 'gi'), text),
    ...collect(new RegExp(String.raw`\breplace\s+into\s+${IDENT}`, 'gi'), text),
    ...collect(new RegExp(String.raw`\bupdate\s+(?:only\s+)?${IDENT}\s+(?:as\s+\w+\s+|\w+\s+)?set\b`, 'gi'), text),
    ...collect(new RegExp(String.raw`\bdelete\s+from\s+${IDENT}`, 'gi'), text),
    ...collect(new RegExp(String.raw`\bmerge\s+into\s+${IDENT}`, 'gi'), text),
  ];
  // "delete from" đã được tính là ghi; chỉ lấy FROM không đứng sau DELETE.
  const reads = [
    ...collect(new RegExp(String.raw`(?<!delete\s{1,10})\bfrom\s+${IDENT}`, 'gi'), text),
    ...collect(new RegExp(String.raw`\bjoin\s+${IDENT}`, 'gi'), text),
  ];

  const kw = keyword.toLowerCase();
  // Cấu trúc tối thiểu theo từ khóa mở đầu.
  if (kw === 'select') {
    const m = new RegExp(String.raw`^\s*\(?\s*select\s+(distinct\s+)?([\s\S]+?)\s+from\s+${IDENT}`, 'i').exec(text);
    if (!m?.[2] || !looksLikeColumnList(m[2])) return undefined;
  } else if (kw === 'insert' || kw === 'replace' || kw === 'merge' || kw === 'delete') {
    if (writes.length === 0) return undefined;
  } else if (kw === 'update') {
    if (writes.length === 0) return undefined;
  } else if (kw === 'with') {
    if (!/\bas\s*\(/i.test(text)) return undefined;
  }
  const isKeyword = (t: string) => /^(select|from|where|set|values|lateral|unnest|only)$/i.test(t);
  const r = [...new Set(reads.filter((t) => !isKeyword(t)))];
  const w = [...new Set(writes.filter((t) => !isKeyword(t)))];
  if (r.length === 0 && w.length === 0) return undefined;
  return { reads: r, writes: w };
}

/** `*`, `a, b.c`, `count(*) as n`, `SUM(total)`... nhưng không phải "an item". */
function looksLikeColumnList(cols: string): boolean {
  const item = String.raw`(?:\*|[\w.]+\.\*|[\w."\`]+|\w+\s*\([^()]*(?:\([^()]*\)[^()]*)*\)|'[^']*'|\d+)(?:\s*::\s*\w+)?(?:\s+(?:as\s+)?[\w"]+)?`;
  const re = new RegExp(String.raw`^\s*${item}(?:\s*,\s*${item})*\s*$`, 'i');
  if (!re.test(cols)) return false;
  // "Select one" -> "one" một từ đơn: chỉ chấp nhận khi có dấu hiệu khác (đã kiểm tra EXTRA_SIGNAL/viết hoa ở trên).
  return true;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Comment `--` hoặc `//` ngay trên dòng `line` (không cách dòng trống). */
function docAbove(lines: string[], line: number, marker: RegExp): string | undefined {
  const out: string[] = [];
  for (let i = line - 2; i >= 0; i--) {
    const l = lines[i] ?? '';
    const m = marker.exec(l);
    if (!m) break;
    out.unshift(l.slice(m[0].length).trim());
  }
  const doc = out.join('\n').trim();
  return doc === '' ? undefined : doc;
}

/** Đọc CREATE TABLE trong file .sql. */
export function parseSqlSchema(text: string): TableDefFact[] {
  const out: TableDefFact[] = [];
  const lines = text.split(/\r?\n/);
  const re = new RegExp(
    String.raw`\bcreate\s+(?:or\s+replace\s+)?(?:(?:global\s+|local\s+)?temp(?:orary)?\s+|unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?${IDENT}\s*\(`,
    'gi',
  );
  for (const m of text.matchAll(re)) {
    const name = m[1];
    if (!name || m.index === undefined) continue;
    // Tìm dấu ')' đóng tương ứng, rồi ';' nếu có.
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (let i = end; i < text.length; i++) {
      const ch = text[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const semi = text.indexOf(';', end);
    const newlineAfter = text.indexOf('\n', end);
    if (semi !== -1 && (newlineAfter === -1 || semi < newlineAfter)) end = semi;
    const startLine = lineAt(text, m.index);
    const doc = docAbove(lines, startLine, /^\s*--\s?/);
    out.push({ name, startLine, endLine: lineAt(text, end), source: 'sql', ...(doc ? { doc } : {}) });
  }
  return out;
}

/** Đọc `model X { ... @@map("x") }` trong schema Prisma. */
export function parsePrismaSchema(text: string): TableDefFact[] {
  const out: TableDefFact[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*model\s+(\w+)\s*\{/.exec(lines[i] ?? '');
    if (!m?.[1]) continue;
    let end = i;
    let mapped: string | undefined;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j] ?? '';
      const map = /@@map\(\s*(?:name\s*:\s*)?"([^"]+)"\s*\)/.exec(l);
      if (map?.[1]) mapped = map[1];
      if (/^\s*\}/.test(l)) {
        end = j;
        break;
      }
    }
    const doc = docAbove(lines, i + 1, /^\s*\/\/\/?\s?/);
    out.push({
      name: mapped ?? m[1],
      startLine: i + 1,
      endLine: end + 1,
      prismaModel: m[1],
      source: 'prisma',
      ...(doc ? { doc } : {}),
    });
    i = end;
  }
  return out;
}

function textAdapter(id: string, ext: string, parse: (text: string) => TableDefFact[]): LanguageAdapter {
  return {
    id,
    extensions: [ext],
    extractText(source: string, ctx: ExtractContext) {
      ctx.facts.tables.push(...parse(source));
    },
  };
}

export const sqlAdapter = textAdapter('sql', '.sql', parseSqlSchema);
export const prismaAdapter = textAdapter('prisma', '.prisma', parsePrismaSchema);
