/**
 * Bộ đọc YAML tối giản, đủ cho file cấu hình serverless (serverless.yml, template.yaml của SAM):
 * map và list theo thụt lề, scalar (có/không ngoặc), list dạng `[a, b]`, comment `#`.
 * Tag như `!GetAtt X.Arn`, `!Ref X` giữ nguyên thành chuỗi. Không hỗ trợ anchor, chuỗi nhiều dòng (`|`, `>`)
 * thì bỏ nội dung. Mỗi giá trị nhớ dòng (từ 1) để làm bằng chứng.
 */

export type YamlValue = { kind: 'scalar'; value: string; line: number } | { kind: 'map'; entries: Map<string, YamlValue>; line: number } | { kind: 'list'; items: YamlValue[]; line: number };

interface Line {
  indent: number;
  text: string;
  line: number;
}

function stripComment(text: string): string {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i);
    }
  }
  return text;
}

function unquote(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

/** `key: value` -> [key, value]; dấu `:` phải theo sau là khoảng trắng hoặc hết dòng. */
function splitKey(text: string): [string, string] | undefined {
  const m = /^("[^"]*"|'[^']*'|[^:#'"][^:]*?)\s*:(?:\s+(.*)|$)/.exec(text);
  if (!m || m[1] === undefined) return undefined;
  return [unquote(m[1]), (m[2] ?? '').trim()];
}

function scalarOrFlow(raw: string, line: number): YamlValue {
  const t = raw.trim();
  if (t.startsWith('[') && t.endsWith(']')) {
    const items = t
      .slice(1, -1)
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => ({ kind: 'scalar', value: unquote(x), line }) as YamlValue);
    return { kind: 'list', items, line };
  }
  return { kind: 'scalar', value: unquote(t), line };
}

export function parseYamlLite(source: string): YamlValue | undefined {
  const lines: Line[] = [];
  const raw = source.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const text = stripComment(raw[i] ?? '').replace(/\s+$/, '');
    if (!text.trim() || text.trim() === '---' || text.trim() === '...') continue;
    const indent = text.length - text.trimStart().length;
    lines.push({ indent, text: text.trim(), line: i + 1 });
  }
  let pos = 0;

  const parseBlock = (indent: number): YamlValue | undefined => {
    const first = lines[pos];
    if (!first || first.indent < indent) return undefined;
    if (first.text.startsWith('- ') || first.text === '-') return parseList(first.indent);
    return parseMap(first.indent);
  };

  const valueAfterKey = (rest: string, line: number, keyIndent: number): YamlValue => {
    if (rest === '' || rest === '|' || rest === '>' || /^[|>][-+]?$/.test(rest)) {
      const next = lines[pos];
      if (rest !== '' && next && next.indent > keyIndent) {
        // chuỗi nhiều dòng: bỏ qua nội dung
        while (lines[pos] && (lines[pos]?.indent ?? 0) > keyIndent) pos++;
        return { kind: 'scalar', value: '', line };
      }
      if (next && (next.indent > keyIndent || (next.indent === keyIndent && next.text.startsWith('- ')))) {
        return parseBlock(next.indent) ?? { kind: 'scalar', value: '', line };
      }
      return { kind: 'scalar', value: '', line };
    }
    return scalarOrFlow(rest, line);
  };

  const parseMap = (indent: number): YamlValue => {
    const entries = new Map<string, YamlValue>();
    const line = lines[pos]?.line ?? 0;
    while (pos < lines.length) {
      const l = lines[pos];
      if (!l || l.indent !== indent || l.text.startsWith('- ')) break;
      const kv = splitKey(l.text);
      pos++;
      if (!kv) continue;
      entries.set(kv[0], valueAfterKey(kv[1], l.line, indent));
    }
    return { kind: 'map', entries, line };
  };

  const parseList = (indent: number): YamlValue => {
    const items: YamlValue[] = [];
    const line = lines[pos]?.line ?? 0;
    while (pos < lines.length) {
      const l = lines[pos];
      if (!l || l.indent !== indent || !(l.text.startsWith('- ') || l.text === '-')) break;
      const rest = l.text === '-' ? '' : l.text.slice(2).trim();
      pos++;
      if (rest === '') {
        const v = parseBlock(indent + 1);
        if (v) items.push(v);
        continue;
      }
      const kv = splitKey(rest);
      if (!kv) {
        items.push(scalarOrFlow(rest, l.line));
        continue;
      }
      // `- key: value` mở một map; các khoá tiếp theo thụt vào đúng cột của `key`.
      const innerIndent = indent + (l.text.length - rest.length);
      const entries = new Map<string, YamlValue>();
      entries.set(kv[0], valueAfterKey(kv[1], l.line, innerIndent));
      while (pos < lines.length) {
        const n = lines[pos];
        if (!n || n.indent !== innerIndent || n.text.startsWith('- ')) break;
        const kv2 = splitKey(n.text);
        pos++;
        if (kv2) entries.set(kv2[0], valueAfterKey(kv2[1], n.line, innerIndent));
      }
      items.push({ kind: 'map', entries, line: l.line });
    }
    return { kind: 'list', items, line };
  };

  return parseBlock(0);
}

export function get(v: YamlValue | undefined, ...keys: string[]): YamlValue | undefined {
  let cur = v;
  for (const k of keys) {
    if (cur?.kind !== 'map') return undefined;
    cur = cur.entries.get(k);
  }
  return cur;
}

export function str(v: YamlValue | undefined): string | undefined {
  return v?.kind === 'scalar' && v.value !== '' ? v.value : undefined;
}
