/* Đọc tham số dòng lệnh của CLI. */

export function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Cờ bật/tắt, không có giá trị đi kèm. Các cờ còn lại (--limit, --scope...) lấy token kế tiếp làm giá trị. */
const BOOLEAN_FLAGS = new Set(['--json', '--no-callers', '--no-schema', '--no-cache']);

export function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a.startsWith('--')) {
      if (!BOOLEAN_FLAGS.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Git Bash/MSYS trên Windows tự đổi tham số bắt đầu bằng `/` thành đường dẫn Windows
 * (`/sessions/:id` -> `C:/Program Files/Git/sessions/:id`). Từ khóa tìm kiếm không phải đường dẫn file: trả lại dạng gốc.
 */
export function restoreMsysPath(word: string): string {
  const m = /^[A-Za-z]:\/(?:[^/]+\/)*?(?:Git|msys64|msys32|cygwin64|cygwin)\/((?:[^/]+\/)*[^/]*)$/i.exec(word);
  return m ? `/${m[1] ?? ''}` : word;
}
