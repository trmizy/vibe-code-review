/* CLI của CodeMap. Chỉ đọc repo, không chạy code trong đó, không gửi dữ liệu ra ngoài. */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CodeGraph } from './graph.js';
import { buildIndex, Indexer, type RepoIndex, type RepoState } from './indexer.js';
import { defaultCacheDir, readCachedState, reusedCount, writeCachedState, type CliCache } from './cliCache.js';
import type { CodeEdge, CodeNode } from './model.js';
import { SearchIndex, type SearchFilter } from './search/search.js';
import { extract, type ExtractOptions } from './extract.js';
import { gitInfo } from './git.js';
import { impactReport, staticLimitsNote, type ImpactEntry } from './analysis.js';
import { getLang, L, langFromLocale, parseLang, plural, setLang } from './l10n.js';
import { analyzeChanges } from './changes.js';
import { arg, positional, restoreMsysPath } from './cliArgs.js';

declare const __dirname: string | undefined;
declare const __filename: string | undefined;

function wasmDir(): string | undefined {
  // Bản bundle: WASM nằm cạnh file CLI. Chạy từ mã nguồn: để Indexer tự tìm trong node_modules.
  if (typeof __dirname === 'string' && existsSync(join(__dirname, 'wasm', 'tree-sitter.wasm'))) return join(__dirname, 'wasm');
  return undefined;
}

function usage(): never {
  const cacheDir = defaultCacheDir();
  console.log(
    L(
      `Cách dùng:
  codemap inspect <repo> [--sample 20] [--certain 0] [--seed N]
      Thống kê node/cạnh, in mẫu cạnh suy đoán (và tùy chọn mẫu cạnh chắc chắn) để soát
  codemap search <repo> <từ khóa...> [--filter all|api|table|function|popular] [--limit 10] [--json]
      Tìm hàm/API/bảng như ô tìm kiếm trên bản đồ (tiếng Việt có dấu hoặc không)
  codemap extract <repo> <id hoặc từ khóa...> [--scope self|direct|all] [--preset default|ai|boss]
                  [--no-callers] [--no-schema] [--out file.md]
      Trích xuất Markdown (code nguyên văn + nơi gọi + API + bảng DB). Từ khóa thì lấy kết quả tìm đầu tiên
  codemap impact <repo> <id hoặc từ khóa...> [--json]
      Sửa mục này thì ảnh hưởng tới API, code, test nào (tách phần dựa trên liên kết suy đoán)
  codemap changes <repo> [--json]
      So với git HEAD: hàm bị sửa/thêm/xoá, hàm bị xoá còn bị gọi, API nên thử lại, test nên chạy

  Lần quét sau chỉ đọc lại file đã đổi: kết quả parse được cache trong ${cacheDir}
  (không ghi vào repo). Tắt bằng --no-cache hoặc biến môi trường CODEMAP_NO_CACHE=1; đổi chỗ bằng CODEMAP_CACHE_DIR.
  Ngôn ngữ: --lang vi|en hoặc CODEMAP_LANG (mặc định theo locale của máy).`,
      `Usage:
  codemap inspect <repo> [--sample 20] [--certain 0] [--seed N]
      Node/edge counts, plus a sample of inferred edges (and optionally certain edges) to review
  codemap search <repo> <words...> [--filter all|api|table|function|popular] [--limit 10] [--json]
      Find functions, APIs and tables like the map's search box (English or Vietnamese, with or without accents)
  codemap extract <repo> <id or words...> [--scope self|direct|all] [--preset default|ai|boss]
                  [--no-callers] [--no-schema] [--out file.md]
      Extract Markdown (exact code + callers + APIs + DB tables). With words, takes the first search result
  codemap impact <repo> <id or words...> [--json]
      Which APIs, code and tests are affected if this changes (inferred links listed separately)
  codemap changes <repo> [--json]
      Compared with git HEAD: changed/added/deleted functions, deleted functions still called, APIs to retest, tests to run

  Later scans re-read only changed files: parse results are cached in ${cacheDir}
  (never in the repository). Turn off with --no-cache or CODEMAP_NO_CACHE=1; move it with CODEMAP_CACHE_DIR.
  Language: --lang en|vi or CODEMAP_LANG (default: the machine's locale).`,
    ),
  );
  process.exit(1);
}


/** Bộ sinh số ngẫu nhiên có seed để có thể chạy lại đúng mẫu đã soát. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function lineOf(root: string, file: string, line: number): string {
  try {
    return (readFileSync(join(root, file), 'utf8').split(/\r?\n/)[line - 1] ?? '').trim().slice(0, 140);
  } catch {
    return '';
  }
}

function label(n: CodeNode | undefined, id: string): string {
  if (!n) return id;
  return n.kind === 'file' ? n.file : `${n.qualifiedName} (${n.file}:${n.startLine})`;
}

function countBy<T>(items: readonly T[], key: (t: T) => string): string {
  const m = new Map<string, number>();
  for (const i of items) m.set(key(i), (m.get(key(i)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(', ');
}

/**
 * Cache bật khi chạy bản bundle (biết được bản build qua kích thước + thời gian sửa của chính file CLI),
 * trừ khi có --no-cache hoặc CODEMAP_NO_CACHE. Chạy từ mã nguồn thì không cache.
 */
function cliCache(args: string[]): CliCache | undefined {
  if (args.includes('--no-cache') || process.env.CODEMAP_NO_CACHE) return undefined;
  if (typeof __filename !== 'string') return undefined;
  try {
    const s = statSync(__filename);
    // Ngôn ngữ nằm trong khoá vì thông báo lỗi cú pháp được lưu trong cache.
    return { dir: defaultCacheDir(), toolVersion: `cli:${s.size}:${Math.round(s.mtimeMs)}:${getLang()}` };
  } catch {
    return undefined;
  }
}

/** Quét repo, dùng lại phần đã parse trong cache nếu có. */
async function scanWithCache(indexer: Indexer, root: string, args: string[]): Promise<{ state: RepoState; reused: number }> {
  const cache = cliCache(args);
  const previous = cache ? readCachedState(cache, root) : undefined;
  const state = await indexer.scan(root, previous ? { previous } : {});
  if (cache) writeCachedState(cache, state);
  return { state, reused: reusedCount(previous, state) };
}

async function load(root: string, args: string[]): Promise<RepoIndex> {
  const dir = wasmDir();
  const indexer = new Indexer(dir ? { wasmDir: dir } : {});
  try {
    const started = performance.now();
    const { state, reused } = await scanWithCache(indexer, root, args);
    const index = { ...buildIndex(state), durationMs: performance.now() - started };
    reportScan(index, reused);
    return index;
  } finally {
    indexer.dispose();
  }
}

/**
 * In ra stderr (để không lẫn vào JSON trên stdout): thời gian quét thật và số file có lỗi cú pháp.
 * Thiếu dòng này thì người dùng (hay agent) không biết kết quả có thể thiếu phần trong các file đó.
 */
function reportScan(index: RepoIndex, reused = 0): void {
  const files = index.nodes.filter((n) => n.kind === 'file').length;
  const seconds = (index.durationMs / 1000).toFixed(1);
  console.error(
    L(
      `Quét ${files} file trong ${seconds} s${reused > 0 ? ` (${reused} file không đổi lấy từ cache)` : ''}.`,
      `Scanned ${files} ${files === 1 ? 'file' : 'files'} in ${seconds} s${reused > 0 ? ` (${reused} unchanged from cache)` : ''}.`,
    ),
  );
  if (index.problems.length > 0) {
    const crashed = index.problems.filter((p) => p.kind === 'crash').length;
    console.error(
      L(
        `Lưu ý: ${index.problems.length} file có lỗi cú pháp${crashed ? ` (${crashed} file bị bỏ hẳn)` : ''}; ` +
          'phần code quanh chỗ lỗi có thể không vào bản đồ. Xem danh sách bằng lệnh inspect.',
        `Note: ${index.problems.length} ${index.problems.length === 1 ? 'file has' : 'files have'} syntax errors${crashed ? ` (${crashed} skipped entirely)` : ''}; ` +
          'code around the errors may be missing from the map. See the list with the inspect command.',
      ),
    );
  }
}

async function inspect(args: string[]): Promise<void> {
  const target = positional(args)[0];
  if (!target) usage();
  const root = resolve(target);
  const sample = Number(arg(args, '--sample') ?? 20);
  const seed = Number(arg(args, '--seed') ?? Date.now() % 100000);
  const index = await load(root, args);
  const graph = new CodeGraph(index.nodes, index.edges);
  const inferred = index.edges.filter((e) => e.confidence === 'inferred');

  console.log(`Repo: ${root}`);
  console.log(`${L('Thời gian', 'Time')}: ${index.durationMs.toFixed(0)} ms`);
  console.log(`File: ${index.files.length} (${L('bỏ qua', 'skipped')} ${index.skipped.length}: ${countBy(index.skipped, (s) => s.reason) || '-'})`);
  console.log(`Node: ${index.nodes.length} (${countBy(index.nodes, (n) => n.kind)})`);
  console.log(`${L('Cạnh', 'Edges')}: ${index.edges.length} (${countBy(index.edges, (e) => e.kind)})`);
  console.log(`${L('Cạnh inferred', 'Inferred edges')}: ${inferred.length} (${index.edges.length ? ((inferred.length / index.edges.length) * 100).toFixed(1) : 0}%)`);
  if (index.problems.length > 0) {
    console.log(`${L('File lỗi', 'Files with errors')}: ${index.problems.length}`);
    for (const p of index.problems.slice(0, 10)) console.log(`  ${p.kind === 'crash' ? L('LỖI', 'CRASH') : L('cú pháp', 'syntax')} ${p.file}: ${p.message}`);
    if (index.problems.length > 10) console.log(L(`  ... và ${index.problems.length - 10} file khác`, `  ... and ${index.problems.length - 10} more files`));
  }

  const random = rng(seed);
  const pick = (from: readonly CodeEdge[], count: number): CodeEdge[] => {
    const pool = [...from];
    const picked: CodeEdge[] = [];
    while (picked.length < count && pool.length > 0) {
      const [e] = pool.splice(Math.floor(random() * pool.length), 1);
      if (e) picked.push(e);
    }
    return picked;
  };
  const show = (title: string, edges: CodeEdge[]): void => {
    if (edges.length === 0) return;
    console.log(`\n${edges.length} ${title} (seed ${seed}, ${L('chạy lại với', 'rerun with')} --seed ${seed}):`);
    edges.forEach((e, i) => {
      console.log(`\n${String(i + 1).padStart(2)}. ${label(graph.node(e.from), e.from)}`);
      console.log(`    --${e.kind}${e.confidence === 'inferred' ? '?' : ''}--> ${label(graph.node(e.to), e.to)}`);
      console.log(`    ${e.evidence.file}:${e.evidence.line}  ${lineOf(root, e.evidence.file, e.evidence.line)}`);
    });
  };
  show(L('cạnh inferred ngẫu nhiên', 'random inferred edges'), pick(inferred, sample));
  const certainCount = Number(arg(args, '--certain') ?? 0);
  if (certainCount > 0) {
    show(L('cạnh certain ngẫu nhiên (không tính imports)', 'random certain edges (imports excluded)'), pick(index.edges.filter((e) => e.confidence === 'certain' && e.kind !== 'imports'), certainCount));
  }
}

async function search(args: string[]): Promise<void> {
  const [target, ...rawWords] = positional(args);
  const words = rawWords.map(restoreMsysPath);
  if (!target || words.length === 0) usage();
  const root = resolve(target);
  const filter = (arg(args, '--filter') ?? 'all') as SearchFilter;
  const limit = Number(arg(args, '--limit') ?? 10);
  const index = await load(root, args);
  const started = performance.now();
  const searchIndex = new SearchIndex(index.nodes, index.edges, { terms: index.terms });
  const results = searchIndex.search(words.join(' '), { filter, limit });
  const ms = performance.now() - started;
  if (args.includes('--json')) {
    console.log(
      JSON.stringify(
        results.map((r) => ({
          id: r.id,
          kind: r.node.kind,
          name: r.node.qualifiedName,
          file: r.node.file,
          line: r.node.startLine,
          match: r.match,
          score: Math.round(r.score),
          usage: r.usage,
          ...(r.handlerId ? { handler: r.handlerId } : {}),
        })),
        null,
        2,
      ),
    );
    return;
  }
  const graph = new CodeGraph(index.nodes, index.edges);
  const scanS = (index.durationMs / 1000).toFixed(1);
  console.log(
    L(
      `${results.length} kết quả cho "${words.join(' ')}" (quét repo ${scanS} s, tìm ${ms.toFixed(0)} ms)`,
      `${results.length} results for "${words.join(' ')}" (repo scan ${scanS} s, search ${ms.toFixed(0)} ms)`,
    ),
  );
  results.forEach((r, i) => {
    const handler = r.handlerId ? graph.node(r.handlerId) : undefined;
    const via = handler ? ` -> ${handler.qualifiedName}` : '';
    console.log(`${String(i + 1).padStart(2)}. [${r.node.kind}] ${r.node.qualifiedName}${via}  ${r.node.file}:${r.node.startLine}  (${r.match}${r.node.isTest ? ', test' : ''}, ${L('dùng', 'used')} ${r.usage})`);
  });
}

function resolveTarget(index: RepoIndex, graph: CodeGraph, query: string): string {
  if (graph.node(query)) return query;
  const [first] = new SearchIndex(index.nodes, index.edges, { terms: index.terms }).search(query, { limit: 1 });
  if (!first) {
    console.error(L(`Không tìm thấy "${query}".`, `Nothing found for "${query}".`));
    process.exit(2);
  }
  // Route được gộp với hàm xử lý của nó trong kết quả tìm; gõ đúng tên hàm thì lấy chính hàm đó.
  const handler = first.handlerId ? graph.node(first.handlerId) : undefined;
  const picked = handler && (handler.name === query || handler.qualifiedName === query) ? handler : first.node;
  console.error(`${L('Lấy', 'Using')} "${picked.qualifiedName}" (${picked.file}:${picked.startLine}).`);
  return picked.id;
}

function entryLine(graph: CodeGraph, e: ImpactEntry): string {
  const n = e.node;
  const chain = e.chain.slice(1).map((id) => graph.node(id)?.qualifiedName ?? id);
  return `  - [${n.kind}] ${n.qualifiedName}  ${n.file}:${n.startLine}  (${L(`cách ${e.depth} bước, qua`, `${e.depth} steps away, via`)} ${chain.join(' -> ')})`;
}

function printImpact(graph: CodeGraph, report: ReturnType<typeof impactReport>): void {
  const groups: [string, ImpactEntry[]][] = [
    [L('API nên thử lại', 'APIs to retest'), report.certain.filter((e) => e.category === 'api')],
    [L('Test nên chạy', 'Tests to run'), report.certain.filter((e) => e.category === 'test')],
    [L('Code khác bị ảnh hưởng', 'Other affected code'), report.certain.filter((e) => e.category === 'code')],
    [L('Chỉ qua liên kết suy đoán', 'Only through inferred links'), report.inferred],
  ];
  for (const [title, entries] of groups) {
    console.log(`\n${title} (${entries.length}):`);
    for (const e of entries.slice(0, 100)) console.log(entryLine(graph, e));
    if (entries.length > 100) console.log(L(`  ... và ${entries.length - 100} mục khác`, `  ... and ${entries.length - 100} more`));
  }
  console.log(`\n${L('Giới hạn', 'Limits')}: ${staticLimitsNote()}`);
}

function impactJson(report: ReturnType<typeof impactReport>) {
  const item = (e: ImpactEntry) => ({ id: e.node.id, kind: e.node.kind, name: e.node.qualifiedName, file: e.node.file, line: e.node.startLine, depth: e.depth, category: e.category, chain: e.chain });
  return { counts: report.counts, certain: report.certain.map(item), inferred: report.inferred.map(item), limits: staticLimitsNote() };
}

async function impactCommand(args: string[]): Promise<void> {
  const [target, ...rawWords] = positional(args);
  const words = rawWords.map(restoreMsysPath);
  if (!target || words.length === 0) usage();
  const index = await load(resolve(target), args);
  const graph = new CodeGraph(index.nodes, index.edges);
  const id = resolveTarget(index, graph, words.join(' '));
  const report = impactReport(graph, [id]);
  if (args.includes('--json')) {
    console.log(JSON.stringify({ target: id, ...impactJson(report) }, null, 2));
    return;
  }
  const c = report.counts;
  const name = graph.node(id)?.qualifiedName ?? id;
  console.log(
    L(
      `Sửa ${name}: ${c.api} API, ${c.code} nơi trong code, ${c.test} test (liên kết chắc chắn); +${c.inferred} qua liên kết suy đoán.`,
      `Changing ${name}: ${plural(c.api, 'API')}, ${plural(c.code, 'place')} in code, ${plural(c.test, 'test')} (certain links); +${c.inferred} through inferred links.`,
    ),
  );
  printImpact(graph, report);
}

async function changesCommand(args: string[]): Promise<void> {
  const [target] = positional(args);
  if (!target) usage();
  const root = resolve(target);
  const dir = wasmDir();
  const indexer = new Indexer(dir ? { wasmDir: dir } : {});
  try {
    const started = performance.now();
    const { state, reused } = await scanWithCache(indexer, root, args);
    const index = { ...buildIndex(state), durationMs: performance.now() - started };
    reportScan(index, reused);
    const graph = new CodeGraph(index.nodes, index.edges);
    const changes = await analyzeChanges(indexer, state, root);
    const report = impactReport(graph, changes.changed.map((c) => c.id));
    if (args.includes('--json')) {
      console.log(JSON.stringify({ ...changes, impact: impactJson(report) }, null, 2));
      return;
    }
    if (changes.status !== 'ok') {
      console.log(changes.message ?? changes.status);
      process.exit(3);
    }
    if (changes.noCommits) console.log(L('Repo chưa có commit nào: mọi file coi là mới.', 'The repository has no commits yet: every file counts as new.'));
    console.log(
      L(
        `${changes.files.length} file đổi, ${changes.changed.length} mục bị sửa/thêm, ${changes.deleted.length} hàm bị xoá.`,
        `${plural(changes.files.length, 'file')} changed, ${plural(changes.changed.length, 'item')} changed or added, ${plural(changes.deleted.length, 'function')} deleted.`,
      ),
    );
    if (changes.changed.length) {
      console.log(L('\nĐã đụng:', '\nTouched:'));
      for (const c of changes.changed) {
        const n = graph.node(c.id);
        console.log(`  - ${c.change === 'added' ? L('MỚI ', 'NEW ') : L('SỬA ', 'EDIT')} [${n?.kind}] ${n?.qualifiedName ?? c.id}  ${n?.file}:${n?.startLine}`);
      }
    }
    const broken = changes.deleted.filter((d) => d.stillCalledBy.length);
    if (changes.deleted.length) {
      console.log(L('\nHàm bị xoá:', '\nDeleted functions:'));
      for (const d of changes.deleted) {
        console.log(`  - ${d.qualifiedName} (${d.file}:${d.line} ${L('ở HEAD', 'at HEAD')})${d.stillCalledBy.length ? L(' — VẪN CÒN NƠI GỌI:', ' — STILL CALLED FROM:') : ''}`);
        for (const c of d.stillCalledBy) console.log(`      ${c.file}:${c.line}`);
      }
    }
    if (broken.length) console.log(L(`\nCẢNH BÁO: ${broken.length} hàm bị xoá/đổi tên nhưng vẫn còn nơi gọi.`, `\nWARNING: ${broken.length} deleted or renamed functions are still called.`));
    printImpact(graph, report);
  } finally {
    indexer.dispose();
  }
}

async function extractCommand(args: string[]): Promise<void> {
  const [target, ...rawWords] = positional(args);
  const words = rawWords.map(restoreMsysPath);
  if (!target || words.length === 0) usage();
  const root = resolve(target);
  const index = await load(root, args);
  const graph = new CodeGraph(index.nodes, index.edges);
  const query = words.join(' ');
  let id = graph.node(query) ? query : undefined;
  if (!id) {
    const [first, ...rest] = new SearchIndex(index.nodes, index.edges, { terms: index.terms }).search(query, { limit: 5 });
    if (!first) {
      console.error(L(`Không tìm thấy "${query}".`, `Nothing found for "${query}".`));
      process.exit(2);
    }
    id = first.id;
    if (rest.length > 0) console.error(`${L('Lấy', 'Using')} "${first.node.qualifiedName}" (${first.node.file}). ${L('Khác', 'Others')}: ${rest.map((r) => r.id).join(', ')}`);
  }
  const scope = (arg(args, '--scope') ?? 'direct') as ExtractOptions['scope'];
  const preset = (arg(args, '--preset') ?? 'default') as ExtractOptions['preset'];
  if (!['self', 'direct', 'all'].includes(scope) || !['default', 'ai', 'boss'].includes(preset)) usage();
  const git = await gitInfo(root);
  const result = extract(
    graph,
    id,
    { scope, preset, includeCallers: !args.includes('--no-callers'), includeSchema: !args.includes('--no-schema') },
    {
      readFile: (file) => {
        try {
          return readFileSync(join(root, file), 'utf8');
        } catch {
          return undefined;
        }
      },
      ...(git.branch ? { branch: git.branch } : {}),
      ...(git.commit ? { commit: git.commit } : {}),
    },
  );
  if (!result) usage();
  if (result.secrets.length > 0) {
    console.error(L(`CẢNH BÁO: ${result.secrets.length} chỗ trông giống khóa bí mật:`, `WARNING: ${result.secrets.length} places look like secrets:`));
    for (const sec of result.secrets) console.error(`  ${sec.file}:${sec.line} ${sec.kind}`);
  }
  const out = arg(args, '--out');
  if (out) {
    writeFileSync(resolve(out), result.markdown, 'utf8');
    console.error(
      L(
        `Đã ghi ${out}: ${result.lines} dòng code, khoảng ${result.estimatedTokens} token (ước lượng).`,
        `Wrote ${out}: ${result.lines} lines of code, about ${result.estimatedTokens} tokens (estimate).`,
      ),
    );
  } else {
    process.stdout.write(result.markdown);
  }
}

/** --lang, rồi CODEMAP_LANG, rồi locale của máy (LC_ALL, LC_MESSAGES, LANG, rồi Intl). */
function chooseLang(args: string[]): void {
  const chosen = parseLang(arg(args, '--lang')) ?? parseLang(process.env.CODEMAP_LANG);
  if (chosen) return setLang(chosen);
  const env = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG;
  setLang(langFromLocale(env && env !== 'C' && env !== 'POSIX' ? env : Intl.DateTimeFormat().resolvedOptions().locale));
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  chooseLang(rest);
  switch (command) {
    case 'inspect':
      await inspect(rest);
      break;
    case 'search':
      await search(rest);
      break;
    case 'extract':
      await extractCommand(rest);
      break;
    case 'impact':
      await impactCommand(rest);
      break;
    case 'changes':
      await changesCommand(rest);
      break;
    default:
      usage();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
