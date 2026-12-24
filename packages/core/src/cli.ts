/* CLI của CodeMap. Chỉ đọc repo, không chạy code trong đó, không gửi dữ liệu ra ngoài. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CodeGraph } from './graph.js';
import { Indexer, type RepoIndex } from './indexer.js';
import type { CodeEdge, CodeNode } from './model.js';
import { SearchIndex, type SearchFilter } from './search/search.js';
import { extract, type ExtractOptions } from './extract.js';
import { gitInfo } from './git.js';

declare const __dirname: string | undefined;

function wasmDir(): string | undefined {
  // Bản bundle: WASM nằm cạnh file CLI. Chạy từ mã nguồn: để Indexer tự tìm trong node_modules.
  if (typeof __dirname === 'string' && existsSync(join(__dirname, 'wasm', 'tree-sitter.wasm'))) return join(__dirname, 'wasm');
  return undefined;
}

function usage(): never {
  console.log(`Cách dùng:
  codemap inspect <repo> [--sample 20] [--certain 0] [--seed N]
      Thống kê node/cạnh, in mẫu cạnh suy đoán (và tùy chọn mẫu cạnh chắc chắn) để soát
  codemap search <repo> <từ khóa...> [--filter all|api|table|function|popular] [--limit 10] [--json]
      Tìm hàm/API/bảng như ô tìm kiếm trên bản đồ (tiếng Việt có dấu hoặc không)
  codemap extract <repo> <id hoặc từ khóa...> [--scope self|direct|all] [--preset default|ai|boss]
                  [--no-callers] [--no-schema] [--out file.md]
      Trích xuất Markdown (code nguyên văn + nơi gọi + API + bảng DB). Từ khóa thì lấy kết quả tìm đầu tiên`);
  process.exit(1);
}

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a.startsWith('--')) {
      i++;
      continue;
    }
    out.push(a);
  }
  return out;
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

async function load(root: string): Promise<RepoIndex> {
  const dir = wasmDir();
  const indexer = new Indexer(dir ? { wasmDir: dir } : {});
  try {
    return await indexer.indexRepo(root);
  } finally {
    indexer.dispose();
  }
}

async function inspect(args: string[]): Promise<void> {
  const target = positional(args)[0];
  if (!target) usage();
  const root = resolve(target);
  const sample = Number(arg(args, '--sample') ?? 20);
  const seed = Number(arg(args, '--seed') ?? Date.now() % 100000);
  const index = await load(root);
  const graph = new CodeGraph(index.nodes, index.edges);
  const inferred = index.edges.filter((e) => e.confidence === 'inferred');

  console.log(`Repo: ${root}`);
  console.log(`Thời gian: ${index.durationMs.toFixed(0)} ms`);
  console.log(`File: ${index.files.length} (bỏ qua ${index.skipped.length}: ${countBy(index.skipped, (s) => s.reason) || '-'})`);
  console.log(`Node: ${index.nodes.length} (${countBy(index.nodes, (n) => n.kind)})`);
  console.log(`Cạnh: ${index.edges.length} (${countBy(index.edges, (e) => e.kind)})`);
  console.log(`Cạnh inferred: ${inferred.length} (${index.edges.length ? ((inferred.length / index.edges.length) * 100).toFixed(1) : 0}%)`);
  if (index.problems.length > 0) {
    console.log(`File lỗi: ${index.problems.length}`);
    for (const p of index.problems.slice(0, 10)) console.log(`  ${p.kind === 'crash' ? 'LỖI' : 'cú pháp'} ${p.file}: ${p.message}`);
    if (index.problems.length > 10) console.log(`  ... và ${index.problems.length - 10} file khác`);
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
    console.log(`\n${edges.length} ${title} (seed ${seed}, chạy lại với --seed ${seed}):`);
    edges.forEach((e, i) => {
      console.log(`\n${String(i + 1).padStart(2)}. ${label(graph.node(e.from), e.from)}`);
      console.log(`    --${e.kind}${e.confidence === 'inferred' ? '?' : ''}--> ${label(graph.node(e.to), e.to)}`);
      console.log(`    ${e.evidence.file}:${e.evidence.line}  ${lineOf(root, e.evidence.file, e.evidence.line)}`);
    });
  };
  show('cạnh inferred ngẫu nhiên', pick(inferred, sample));
  const certainCount = Number(arg(args, '--certain') ?? 0);
  if (certainCount > 0) {
    show('cạnh certain ngẫu nhiên (không tính imports)', pick(index.edges.filter((e) => e.confidence === 'certain' && e.kind !== 'imports'), certainCount));
  }
}

async function search(args: string[]): Promise<void> {
  const [target, ...words] = positional(args);
  if (!target || words.length === 0) usage();
  const root = resolve(target);
  const filter = (arg(args, '--filter') ?? 'all') as SearchFilter;
  const limit = Number(arg(args, '--limit') ?? 10);
  const index = await load(root);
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
  console.log(`${results.length} kết quả cho "${words.join(' ')}" (${ms.toFixed(0)} ms, gồm dựng chỉ mục)`);
  results.forEach((r, i) => {
    const handler = r.handlerId ? graph.node(r.handlerId) : undefined;
    const via = handler ? ` -> ${handler.qualifiedName}` : '';
    console.log(`${String(i + 1).padStart(2)}. [${r.node.kind}] ${r.node.qualifiedName}${via}  ${r.node.file}:${r.node.startLine}  (${r.match}${r.node.isTest ? ', test' : ''}, dùng ${r.usage})`);
  });
}

async function extractCommand(args: string[]): Promise<void> {
  const [target, ...words] = positional(args);
  if (!target || words.length === 0) usage();
  const root = resolve(target);
  const index = await load(root);
  const graph = new CodeGraph(index.nodes, index.edges);
  const query = words.join(' ');
  let id = graph.node(query) ? query : undefined;
  if (!id) {
    const [first, ...rest] = new SearchIndex(index.nodes, index.edges, { terms: index.terms }).search(query, { limit: 5 });
    if (!first) {
      console.error(`Không tìm thấy "${query}".`);
      process.exit(2);
    }
    id = first.id;
    if (rest.length > 0) console.error(`Lấy "${first.node.qualifiedName}" (${first.node.file}). Khác: ${rest.map((r) => r.id).join(', ')}`);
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
    console.error(`CẢNH BÁO: ${result.secrets.length} chỗ trông giống khóa bí mật:`);
    for (const sec of result.secrets) console.error(`  ${sec.file}:${sec.line} ${sec.kind}`);
  }
  const out = arg(args, '--out');
  if (out) {
    writeFileSync(resolve(out), result.markdown, 'utf8');
    console.error(`Đã ghi ${out}: ${result.lines} dòng code, khoảng ${result.estimatedTokens} token (ước lượng).`);
  } else {
    process.stdout.write(result.markdown);
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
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
    default:
      usage();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
