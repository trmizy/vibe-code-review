/*
 * Vá tạm cho grammar tree-sitter-typescript (bản trong @vscode/tree-sitter-wasm 0.3.1, mới nhất hiện có)
 * báo lỗi cú pháp với hai dạng TypeScript hợp lệ:
 *
 *   1. Tagged template có kiểu generic kết thúc bằng `[]`:  prisma.$queryRaw<Row[]>`SELECT ...`
 *   2. Kiểu `import("x").T` theo sau bởi `[]`, `<U>`, `.A.B` hoặc nằm trong ngoặc: import("./x").AgentBlock[]
 *   3. Gán cho biến tên `abstract` ở đầu câu lệnh: `abstract = true;` (grammar tưởng là từ khoá `abstract class`)
 *
 * Chỉ đổi văn bản đưa vào parser, giữ nguyên độ dài và mọi ký xuống dòng để dòng/cột của mọi node không đổi.
 * Nội dung gốc của file (dùng cho trích xuất, tìm kiếm) không bị đụng tới.
 */

/** Chiều dài tối đa của phần kiểu generic được xét, để không quét ngược quá xa. */
const MAX_TYPE_ARGS = 2000;

function blank(text: string): string {
  return text.replace(/[^\n\r]/g, ' ');
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\w$]/.test(ch);
}

/**
 * Dạng 1: xoá `<...>` đứng ngay trước dấu backtick, nếu trước `<` là tên, `)` hoặc `]`.
 * Kiểu generic không có ích cho bản đồ nên bỏ đi không mất gì.
 */
function blankTemplateTypeArgs(source: string): string {
  let out = source;
  for (let i = source.indexOf('>`'); i >= 0; i = source.indexOf('>`', i + 1)) {
    let depth = 0;
    let start = -1;
    for (let j = i; j >= 0 && i - j < MAX_TYPE_ARGS; j--) {
      const ch = source[j];
      if (ch === '`') break;
      if (ch === '>' && source[j - 1] !== '=') depth++;
      else if (ch === '<') {
        depth--;
        if (depth === 0) {
          start = j;
          break;
        }
      }
    }
    if (start <= 0) continue;
    const before = source[start - 1];
    if (!isIdentChar(before) && before !== ')' && before !== ']') continue;
    out = out.slice(0, start) + blank(source.slice(start, i + 1)) + out.slice(i + 1);
  }
  return out;
}

/** `import("x")` hay `import('x')` theo sau bởi `.Tên`. */
const IMPORT_TYPE = /\bimport\([ \t]*(["'])[^"'\n]*\1[ \t]*\)(?=[ \t]*\.[ \t]*([A-Za-z_$][\w$]*))/g;

/** Thuộc tính của Promise: `import("x").then(...)` là import động ở dạng giá trị, phải giữ nguyên. */
const PROMISE_MEMBERS = new Set(['then', 'catch', 'finally']);

/**
 * Dạng 2: thay `import("x")` (ở vị trí kiểu) bằng một tên cùng độ dài, để `____.T[]` là kiểu hợp lệ.
 * Import động dạng giá trị (`await import("x")`, `import("x").then`) không có `.Tên` khác phía sau nên được giữ nguyên.
 */
function replaceImportTypes(source: string): string {
  return source.replace(IMPORT_TYPE, (match: string, _quote: string, member: string) =>
    PROMISE_MEMBERS.has(member) ? match : '_'.repeat(match.length),
  );
}

/** `abstract` là vế trái của phép gán (`=`, `+=`, `??=`...), không phải `==`/`=>`. */
const ABSTRACT_ASSIGN = /\babstract(?=[ \t]*(?:\*\*|\?\?|&&|\|\||<<|>>>?|[-+*/%&|^])?=(?![=>]))/g;

/** Dạng 3: đổi tên biến `abstract` thành một tên cùng độ dài khi nó bị gán. */
function renameAbstractAssignments(source: string): string {
  return source.replace(ABSTRACT_ASSIGN, 'abstrac_');
}

export function prepareTypeScriptSource(source: string): string {
  let out = source;
  if (out.includes('>`')) out = blankTemplateTypeArgs(out);
  if (out.includes('import(')) out = replaceImportTypes(out);
  if (out.includes('abstract')) out = renameAbstractAssignments(out);
  return out;
}
