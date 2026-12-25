import type { CodeGraph } from './graph.js';
import { L } from './l10n.js';
import type { CodeEdge, CodeNode, EdgeKind } from './model.js';

/**
 * Trích xuất một mục trên bản đồ thành Markdown để dán cho AI hoặc gửi người khác.
 * Hàm thuần: nội dung file được truyền vào qua `readFile`, nên extension có thể đưa cả phần chưa lưu.
 * Code trong khối ``` giữ nguyên từng ký tự so với file gốc.
 */

export type ExtractScope = 'self' | 'direct' | 'all';
export type ExtractPreset = 'default' | 'ai' | 'boss';

export interface ExtractOptions {
  /** self: chỉ đoạn này; direct: kèm code nó gọi trực tiếp (mặc định); all: kèm mọi phụ thuộc trong repo. */
  scope: ExtractScope;
  includeCallers: boolean;
  includeSchema: boolean;
  preset: ExtractPreset;
}

export const DEFAULT_EXTRACT_OPTIONS: ExtractOptions = { scope: 'direct', includeCallers: true, includeSchema: true, preset: 'default' };

export interface ExtractContext {
  /** Nội dung hiện tại của file (đường dẫn như trên bản đồ); undefined nếu không đọc được. */
  readFile(file: string): string | undefined;
  branch?: string;
  commit?: string;
}

export interface SecretHit {
  file: string;
  line: number;
  kind: string;
}

export interface ExtractSection {
  file: string;
  startLine: number;
  endLine: number;
  /** Đúng từng ký tự như trong file (không gồm ký tự xuống dòng cuối cùng). */
  code: string;
}

export interface ExtractResult {
  markdown: string;
  sections: ExtractSection[];
  /** Tổng số dòng code đã trích. */
  lines: number;
  /** Ước lượng thô: số ký tự / 4. Không phải số token thật của model nào. */
  estimatedTokens: number;
  files: string[];
  secrets: SecretHit[];
  /** File không đọc được (đã xoá, quá lớn...). */
  missing: string[];
  /** Phạm vi "all" bị cắt bớt vì quá nhiều phụ thuộc. */
  truncated: boolean;
}

const DEPENDENCY_KINDS: ReadonlySet<EdgeKind> = new Set(['calls', 'handles', 'uses']);
const CALLER_KINDS: ReadonlySet<EdgeKind> = new Set(['calls', 'handles', 'uses', 'tests']);
const TABLE_USER_KINDS: ReadonlySet<EdgeKind> = new Set(['reads', 'writes', 'uses']);
const MAX_DEPENDENCIES = 300;
const MAX_API_DEPTH = 8;

const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: 'ts',
  tsx: 'tsx',
  js: 'js',
  jsx: 'jsx',
  mjs: 'js',
  cjs: 'js',
  py: 'python',
  sql: 'sql',
  prisma: 'prisma',
};

// Hàm (không phải hằng) để đọc ngôn ngữ lúc gọi, không phải lúc nạp module.
const scopeLabel = (scope: ExtractScope): string =>
  ({
    self: L('chỉ đoạn này', 'this code only'),
    direct: L('kèm code nó gọi trực tiếp', 'with the code it calls directly'),
    all: L('kèm toàn bộ phụ thuộc trong repo', 'with every dependency in the repo'),
  })[scope];

const kindLabel = (kind: string): string =>
  ({
    folder: L('thư mục', 'folder'),
    file: 'file',
    class: 'class',
    function: L('hàm', 'function'),
    method: 'method',
    route: 'API',
    table: L('bảng DB', 'DB table'),
  })[kind] ?? kind;

export function extract(graph: CodeGraph, id: string, options: ExtractOptions, ctx: ExtractContext): ExtractResult | undefined {
  return extractNodes(graph, [id], options, ctx);
}

/** Trích cả một đường đi (từ "Chỉ đường"): code của mọi node trên đường, kèm từng chặng. */
export function extractRoute(graph: CodeGraph, steps: readonly CodeEdge[], options: ExtractOptions, ctx: ExtractContext): ExtractResult | undefined {
  if (steps.length === 0) return undefined;
  const ids = [steps[0]?.from ?? '', ...steps.map((e) => e.to)];
  const label = (nodeId: string) => {
    const n = graph.node(nodeId);
    return n ? (n.kind === 'file' ? n.file : n.qualifiedName) : nodeId;
  };
  const lines = steps.map(
    (e, i) =>
      `${i + 1}. \`${label(e.from)}\` --${e.kind}--> \`${label(e.to)}\` (${L('tại', 'at')} \`${e.evidence.file}:${e.evidence.line}\`${e.confidence === 'inferred' ? L(', suy đoán', ', inferred') : ''})`,
  );
  return extractNodes(graph, ids, options, ctx, { title: `${label(ids[0] ?? '')} → ${label(ids[ids.length - 1] ?? '')}`, steps: lines });
}

interface RouteExtra {
  title: string;
  steps: string[];
}

function extractNodes(graph: CodeGraph, ids: readonly string[], options: ExtractOptions, ctx: ExtractContext, route?: RouteExtra): ExtractResult | undefined {
  const targets = ids.map((i) => graph.node(i)).filter((n): n is CodeNode => n !== undefined);
  const target = targets[0];
  if (!target) return undefined;

  // 1. Các node có code cần lấy.
  const own = [...new Map(targets.flatMap((t) => ownNodes(graph, t)).map((n) => [n.id, n])).values()];
  const deps = new Map<string, CodeNode>();
  let truncated = false;
  if (options.scope !== 'self') {
    // Class/file: lời gọi nằm ở các hàm con nên duyệt từ cả các hàm con.
    const sources = own.flatMap((n) => (n.kind === 'class' || n.kind === 'file' ? [n, ...graph.descendants(n.id)] : [n]));
    const queue = [...sources];
    const seen = new Set(sources.map((n) => n.id));
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) break;
      for (const e of graph.outgoingOf(current.id)) {
        if (!DEPENDENCY_KINDS.has(e.kind) || seen.has(e.to)) continue;
        const dep = graph.node(e.to);
        if (!dep || dep.kind === 'table' || dep.kind === 'folder') continue;
        seen.add(e.to);
        if (deps.size >= MAX_DEPENDENCIES) {
          truncated = true;
          break;
        }
        deps.set(dep.id, dep);
        if (options.scope === 'all') queue.push(dep);
      }
    }
  }
  const codeNodes = [...own, ...deps.values()];

  // 2. Bảng DB mà các node trên đọc/ghi.
  const tables = new Map<string, { node: CodeNode; ops: Set<string> }>();
  const tableSources = codeNodes.flatMap((n) => (n.kind === 'class' || n.kind === 'file' ? [n, ...graph.descendants(n.id)] : [n]));
  for (const n of tableSources) {
    for (const e of graph.outgoingOf(n.id)) {
      const t = graph.node(e.to);
      if (!t || t.kind !== 'table') continue;
      const entry = tables.get(t.id) ?? { node: t, ops: new Set<string>() };
      entry.ops.add(e.kind === 'writes' ? L('ghi', 'writes') : e.kind === 'reads' ? L('đọc', 'reads') : L('dùng', 'uses'));
      tables.set(t.id, entry);
    }
  }
  for (const t of targets) if (t.kind === 'table' && !tables.has(t.id)) tables.set(t.id, { node: t, ops: new Set() });

  // 3. Khoảng dòng theo file, gộp chỗ chồng nhau.
  const ranges = new Map<string, [number, number][]>();
  const addRange = (n: CodeNode) => {
    if (n.kind === 'folder' || n.startLine < 1) return;
    const list = ranges.get(n.file) ?? [];
    list.push([n.startLine, Math.max(n.startLine, n.endLine)]);
    ranges.set(n.file, list);
  };
  for (const n of codeNodes) addRange(n);
  const schemaRanges = new Map<string, [number, number][]>();
  if (options.includeSchema || target.kind === 'table') {
    for (const { node } of tables.values()) {
      if (node.startLine < 1) continue;
      const list = schemaRanges.get(node.file) ?? [];
      list.push([node.startLine, Math.max(node.startLine, node.endLine)]);
      schemaRanges.set(node.file, list);
    }
  }
  const missing: string[] = [];
  const cache = new Map<string, string | undefined>();
  const read = (file: string) => {
    if (!cache.has(file)) cache.set(file, ctx.readFile(file));
    return cache.get(file);
  };
  const toSections = (map: Map<string, [number, number][]>, exclude?: Map<string, [number, number][]>): ExtractSection[] => {
    const out: ExtractSection[] = [];
    // File của mục đang trích lên trước, sau đó theo tên.
    const files = [...map.keys()].sort((a, b) => (a === target.file ? -1 : b === target.file ? 1 : a < b ? -1 : a > b ? 1 : 0));
    for (const file of files) {
      const text = read(file);
      if (text === undefined) {
        if (!missing.includes(file)) missing.push(file);
        continue;
      }
      let merged = mergeRanges(map.get(file) ?? []);
      // Phần schema đã nằm trong code thì không lặp lại.
      const already = exclude?.get(file);
      if (already) merged = subtractRanges(merged, mergeRanges(already));
      for (const [s, e] of merged) out.push({ file, startLine: s, endLine: e, code: sliceLines(text, s, e) });
    }
    return out;
  };
  const sections = toSections(ranges);
  const schemaSections = options.includeSchema || target.kind === 'table' ? toSections(schemaRanges, ranges) : [];

  // 4. API liên quan và nơi gọi.
  const apis = relatedApis(graph, target);
  const callers = options.includeCallers ? (target.kind === 'table' ? callersOf(graph, [target], TABLE_USER_KINDS) : callersOf(graph, own, CALLER_KINDS)) : [];
  const callees = deps.size > 0 ? [...deps.values()] : [];

  const allSections = [...sections, ...schemaSections];
  const lines = allSections.reduce((sum, s) => sum + (s.endLine - s.startLine + 1), 0);
  const secrets = allSections.flatMap(findSecrets);

  const markdownWithoutStats = (stats: string) =>
    render({ target, options, ctx, apis, callers, callees, tables: [...tables.values()], sections, schemaSections, missing, truncated, stats, ...(route ? { route } : {}) });
  // Ước lượng token sau khi đã có toàn bộ nội dung (vòng hai để con số nằm trong chính văn bản).
  const draft = markdownWithoutStats(statsLine(lines, 0));
  const estimatedTokens = estimateTokens(draft);
  const markdown = markdownWithoutStats(statsLine(lines, estimatedTokens));

  return {
    markdown,
    sections: allSections,
    lines,
    estimatedTokens,
    files: [...new Set(allSections.map((s) => s.file))],
    secrets,
    missing,
    truncated,
  };
}

/** Node có code của chính mục: route kèm hàm xử lý; file là cả file. */
function ownNodes(graph: CodeGraph, target: CodeNode): CodeNode[] {
  if (target.kind === 'folder' || target.kind === 'table') return [];
  const out = [target];
  if (target.kind === 'route') {
    for (const e of graph.outgoingOf(target.id)) {
      if (e.kind !== 'handles') continue;
      const h = graph.node(e.to);
      if (h) out.push(h);
    }
  }
  return out;
}

function relatedApis(graph: CodeGraph, target: CodeNode): CodeNode[] {
  if (target.kind === 'route') return [target];
  const found = new Map<string, CodeNode>();
  let frontier = [target.id];
  const seen = new Set(frontier);
  for (let depth = 0; depth < MAX_API_DEPTH && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const e of graph.incomingOf(id)) {
        if (!DEPENDENCY_KINDS.has(e.kind) || seen.has(e.from)) continue;
        seen.add(e.from);
        const n = graph.node(e.from);
        if (!n || n.isTest) continue;
        if (n.kind === 'route') found.set(n.id, n);
        else next.push(n.id);
      }
    }
    frontier = next;
  }
  return [...found.values()].sort((a, b) => (a.qualifiedName < b.qualifiedName ? -1 : 1));
}

function callersOf(graph: CodeGraph, own: readonly CodeNode[], kinds: ReadonlySet<EdgeKind>): { node: CodeNode; edge: CodeEdge }[] {
  const ownIds = new Set(own.map((n) => n.id));
  const out: { node: CodeNode; edge: CodeEdge }[] = [];
  const seen = new Set<string>();
  for (const n of own) {
    for (const e of graph.incomingOf(n.id)) {
      if (!kinds.has(e.kind) || ownIds.has(e.from) || seen.has(e.from)) continue;
      const from = graph.node(e.from);
      if (!from) continue;
      seen.add(e.from);
      out.push({ node: from, edge: e });
    }
  }
  return out.sort((a, b) => Number(a.node.isTest) - Number(b.node.isTest) || (a.node.qualifiedName < b.node.qualifiedName ? -1 : 1));
}

export function mergeRanges(ranges: readonly [number, number][]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    // Chồng nhau hoặc liền kề thì gộp.
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

function subtractRanges(ranges: readonly [number, number][], remove: readonly [number, number][]): [number, number][] {
  let out = ranges.map((r) => [...r] as [number, number]);
  for (const [rs, re] of remove) {
    const next: [number, number][] = [];
    for (const [s, e] of out) {
      if (re < s || rs > e) next.push([s, e]);
      else {
        if (s < rs) next.push([s, rs - 1]);
        if (e > re) next.push([re + 1, e]);
      }
    }
    out = next;
  }
  return out;
}

/** Dòng s..e (tính từ 1) của file, giữ nguyên ký tự; bỏ BOM đầu file và ký tự xuống dòng cuối. */
export function sliceLines(text: string, start: number, end: number): string {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let line = 1;
  let from = start === 1 ? 0 : -1;
  let to = source.length;
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) !== 10) continue;
    line++;
    if (line === start) from = i + 1;
    if (line === end + 1) {
      to = i;
      break;
    }
  }
  if (from < 0) return '';
  let out = source.slice(from, to);
  if (out.endsWith('\r')) out = out.slice(0, -1);
  return out;
}

/** Hàng rào code đủ dài để không bị đóng sớm bởi ``` nằm trong code. */
export function fenceFor(code: string): string {
  let longest = 0;
  for (const m of code.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function statsLine(lines: number, tokens: number): string {
  const t = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
  return L(`${lines} dòng code, khoảng ${t} token (ước lượng: số ký tự / 4)`, `${lines} lines of code, about ${t} tokens (estimate: characters / 4)`);
}

const SECRET_PATTERNS: { kind: string | [vi: string, en: string]; re: RegExp }[] = [
  { kind: ['Khóa riêng (private key)', 'Private key'], re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY/ },
  { kind: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { kind: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'Stripe key', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { kind: 'API key (sk-...)', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { kind: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { kind: ['Chuỗi kết nối có mật khẩu', 'Connection string with a password'], re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:[^\s@'"]{3,}@[^\s'"]+/i },
  {
    kind: ['Mật khẩu/khóa gán cứng', 'Hard-coded password or key'],
    re: /\b[A-Za-z0-9_]*(?:password|passwd|pwd|secret|api_?key|apikey|access_?token|auth_?token|private_?key|client_?secret)[A-Za-z0-9_]*["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i,
  },
];

/** Dòng trông giống khóa bí mật, để cảnh báo trước khi sao chép. Chỉ là heuristic. */
export function findSecrets(section: ExtractSection): SecretHit[] {
  const out: SecretHit[] = [];
  section.code.split('\n').forEach((text, i) => {
    for (const { kind, re } of SECRET_PATTERNS) {
      if (re.test(text) && !/process\.env|os\.environ|getenv|example|placeholder|changeme|xxx+|<[^>]+>/i.test(text)) {
        out.push({ file: section.file, line: section.startLine + i, kind: typeof kind === 'string' ? kind : L(...kind) });
        break;
      }
    }
  });
  return out;
}

interface RenderInput {
  target: CodeNode;
  options: ExtractOptions;
  ctx: ExtractContext;
  apis: CodeNode[];
  callers: { node: CodeNode; edge: CodeEdge }[];
  callees: CodeNode[];
  tables: { node: CodeNode; ops: Set<string> }[];
  sections: ExtractSection[];
  schemaSections: ExtractSection[];
  missing: string[];
  truncated: boolean;
  stats: string;
  route?: RouteExtra;
}

function where(n: CodeNode): string {
  if (n.kind === 'folder') return n.file;
  return n.startLine > 0 ? `${n.file}:${n.startLine}${n.endLine > n.startLine ? `-${n.endLine}` : ''}` : n.file;
}

function codeBlocks(sections: readonly ExtractSection[], level: string): string[] {
  const out: string[] = [];
  for (const s of sections) {
    const ext = s.file.slice(s.file.lastIndexOf('.') + 1).toLowerCase();
    const fence = fenceFor(s.code);
    out.push(`${level} ${s.file} (${L('dòng', 'lines')} ${s.startLine}-${s.endLine})`, '', `${fence}${LANGUAGE_BY_EXT[ext] ?? ''}`, s.code, fence, '');
  }
  return out;
}

function render(input: RenderInput): string {
  const { target, options, ctx, apis, callers, callees, tables, sections, schemaSections, missing, truncated, stats, route } = input;
  const out: string[] = [];
  const title = route ? route.title : target.kind === 'file' ? target.file : target.qualifiedName;
  const routeSection = route ? [L(`## Đường đi (${route.steps.length} chặng)`, `## Route (${route.steps.length} steps)`), '', ...route.steps, ''] : [];
  const meta = [
    `- ${L('Vị trí', 'Location')}: \`${where(target)}\``,
    `- ${L('Loại', 'Kind')}: ${kindLabel(target.kind)}`,
    ctx.branch || ctx.commit
      ? `- ${L('Nhánh', 'Branch')}: ${ctx.branch ? `\`${ctx.branch}\`` : L('(không rõ)', '(unknown)')}${ctx.commit ? ` · commit \`${ctx.commit.slice(0, 12)}\`` : ''}`
      : L('- Nhánh: (không phải git repo)', '- Branch: (not a git repository)'),
    `- ${L('Phạm vi', 'Scope')}: ${scopeLabel(options.scope)}`,
    `- ${L('Kích thước', 'Size')}: ${stats}`,
  ];
  const apiLines = apis.map((a) => `- \`${a.qualifiedName}\` (${where(a)})`);
  const callerLines = callers.map(
    ({ node, edge }) =>
      `- \`${node.kind === 'file' ? node.file : node.qualifiedName}\` ${edge.kind === 'reads' ? L('đọc', 'reads') : edge.kind === 'writes' ? L('ghi', 'writes') : L('gọi', 'calls')} ${L('ở', 'at')} \`${edge.evidence.file}:${edge.evidence.line}\`${node.isTest ? ' (test)' : ''}${edge.confidence === 'inferred' ? L(' (suy đoán)', ' (inferred)') : ''}`,
  );
  const calleeLines = callees.map((c) => `- \`${c.qualifiedName}\` (${where(c)})`);
  const tableLines = tables.map(({ node, ops }) => `- \`${node.name}\`${ops.size ? ` (${[...ops].join(', ')})` : ''} — ${where(node)}`);
  const notes: string[] = [];
  if (truncated) notes.push(L(`> Lưu ý: có hơn ${MAX_DEPENDENCIES} phụ thuộc, chỉ lấy ${MAX_DEPENDENCIES} cái đầu.`, `> Note: more than ${MAX_DEPENDENCIES} dependencies, only the first ${MAX_DEPENDENCIES} are included.`));
  if (missing.length) notes.push(`${L('> Lưu ý: không đọc được', '> Note: could not read')} ${missing.map((m) => `\`${m}\``).join(', ')}.`);

  const section = (heading: string, lines: string[]) => (lines.length ? [`## ${heading}`, '', ...lines, ''] : []);

  if (options.preset === 'boss') {
    out.push(`# ${L('Tóm tắt', 'Summary')}: ${title}`, '', ...meta, '', ...routeSection);
    out.push(...section(`${L('API liên quan', 'Related APIs')} (${apis.length})`, apiLines.length ? apiLines : [L('- Không có API nào dẫn tới đây.', '- No API leads here.')]));
    if (options.includeCallers) out.push(...section(`${L('Được gọi bởi', 'Called by')} (${callers.length})`, callerLines.length ? callerLines : [L('- Không thấy nơi gọi trong repo.', '- No callers found in the repo.')]));
    if (calleeLines.length) out.push(...section(`${L('Gọi tới', 'Calls')} (${callees.length})`, calleeLines));
    if (tableLines.length) out.push(...section(`${L('Bảng DB', 'DB tables')} (${tables.length})`, tableLines));
    out.push(...notes, ...(notes.length ? [''] : []));
    out.push(L('## Phụ lục: code', '## Appendix: code'), '', ...codeBlocks(sections, '###'));
    if (schemaSections.length) out.push(L('## Phụ lục: schema bảng DB', '## Appendix: DB table schemas'), '', ...codeBlocks(schemaSections, '###'));
    return finish(out);
  }

  if (options.preset === 'ai') {
    out.push(L('## Yêu cầu', '## Request'), '', '', '', '---', '');
    out.push(
      L(
        `Dưới đây là code liên quan tới \`${title}\` trong repo, kèm nơi gọi và bảng DB. Code giữ nguyên, có số dòng ở tiêu đề mỗi đoạn.`,
        `Below is the code related to \`${title}\` in the repo, with its callers and DB tables. The code is unchanged; each block's heading gives its line numbers.`,
      ),
      '',
    );
  }
  out.push(`# ${route ? L('Đường đi', 'Route') : L('Trích xuất', 'Extract')}: ${title}`, '', ...meta, '', ...routeSection);
  out.push(...section(`${L('API liên quan', 'Related APIs')} (${apis.length})`, apiLines));
  if (options.includeCallers) out.push(...section(`${L('Nơi gọi', 'Callers')} (${callers.length})`, callerLines.length ? callerLines : [L('- Không thấy nơi gọi trong repo.', '- No callers found in the repo.')]));
  if (tableLines.length) out.push(...section(L('Bảng DB liên quan', 'Related DB tables'), tableLines));
  out.push(...notes, ...(notes.length ? [''] : []));
  if (sections.length) out.push('## Code', '', ...codeBlocks(sections, '###'));
  if (schemaSections.length) out.push(L('## Schema bảng DB', '## DB table schemas'), '', ...codeBlocks(schemaSections, '###'));
  return finish(out);
}

function finish(lines: string[]): string {
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return `${lines.join('\n')}\n`;
}
