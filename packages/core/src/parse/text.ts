/** Tiện ích xử lý văn bản dùng chung cho các adapter. */

/** Bỏ BOM ở đầu file. Không đổi số dòng. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

const TEST_PATH = [
  /(^|\/)__tests__\//,
  /(^|\/)(test|tests|spec|specs|e2e|__mocks__)\//,
  /\.(test|spec|e2e)\.[cm]?[jt]sx?$/,
  /(^|\/)test_[^/]*\.py$/,
  /(^|\/)[^/]*_test\.py$/,
  /(^|\/)conftest\.py$/,
  /_test\.go$/,
  /(^|\/)src\/test\//,
  /[A-Za-z0-9](Test|Tests|Spec|IT)\.(java|kt|kts|cs|php|swift|scala)$/,
  /_(spec|test)\.rb$/,
  /(^|\/)test_[^/]*\.rb$/,
  /_test\.(dart|rs|cc|cpp|c)$/,
  /(^|\/)([^/]*\.)?(Tests?|UnitTests|IntegrationTests)\//,
];

/** File test theo quy ước đặt tên phổ biến của từng ngôn ngữ (JS/TS, Python, Go, Java/Kotlin, C#, PHP, Ruby, Rust...). */
export function isTestFile(path: string): boolean {
  return TEST_PATH.some((re) => re.test(path));
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]?.trim() === '') start++;
  while (end > start && lines[end - 1]?.trim() === '') end--;
  return lines.slice(start, end);
}

/** Làm sạch `/** ... *\/` hoặc chuỗi các dòng `//`. Trả về undefined nếu rỗng. */
export function cleanJsComment(raw: string): string | undefined {
  let lines: string[];
  if (raw.startsWith('/*')) {
    const body = raw.replace(/^\/\*\*?/, '').replace(/\*\/$/, '');
    lines = body.split(/\r?\n/).map((l) => l.replace(/^\s*\*( ?)/, '').trimEnd());
    lines = lines.map((l) => l.trim());
  } else {
    lines = raw.split(/\r?\n/).map((l) => l.replace(/^\s*\/\/\s?/, '').trimEnd());
  }
  const out = trimBlankEdges(lines).join('\n').trim();
  return out === '' ? undefined : out;
}

/** Giống inspect.cleandoc của Python. */
export function cleanPyDocstring(raw: string): string | undefined {
  const m = /^[rRuUbBfF]{0,2}("""|'''|"|')([\s\S]*)\1$/.exec(raw);
  if (!m) return undefined;
  const lines = (m[2] ?? '').split(/\r?\n/);
  const first = (lines[0] ?? '').trim();
  const rest = lines.slice(1);
  let indent = Infinity;
  for (const l of rest) {
    if (l.trim() === '') continue;
    indent = Math.min(indent, l.length - l.trimStart().length);
  }
  const dedented = rest.map((l) => (indent === Infinity ? l.trim() : l.slice(indent).trimEnd()));
  const out = trimBlankEdges([first, ...dedented]).join('\n').trim();
  return out === '' ? undefined : out;
}
