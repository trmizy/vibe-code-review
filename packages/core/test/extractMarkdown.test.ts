import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { CodeGraph, DEFAULT_EXTRACT_OPTIONS, extract, fenceFor, mergeRanges, type ExtractOptions } from '../src/index.js';
import type { RepoIndex } from '../src/node.js';
import { FIXTURES, indexer } from './helpers.js';

/** Cắt dòng theo cách độc lập với code đang test: tách theo \n, giữ \r ở giữa, bỏ \r cuối. */
function expectedSlice(raw: string, start: number, end: number): string {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const out = text.split('\n').slice(start - 1, end).join('\n');
  return out.endsWith('\r') ? out.slice(0, -1) : out;
}

/** Đọc lại các khối code từ Markdown: tiêu đề "### file (dòng a-b)" rồi khối có hàng rào. */
function blocks(markdown: string): { file: string; start: number; end: number; code: string }[] {
  const re = /^### (.+) \(dòng (\d+)-(\d+)\)\n\n(`{3,})[a-z]*\n([\s\S]*?)\n\4$/gm;
  return [...markdown.matchAll(re)].map((m) => ({ file: m[1] ?? '', start: Number(m[2]), end: Number(m[3]), code: m[5] ?? '' }));
}

const opts = (over: Partial<ExtractOptions> = {}): ExtractOptions => ({ ...DEFAULT_EXTRACT_OPTIONS, ...over });

let index: RepoIndex;
let graph: CodeGraph;
const root = join(FIXTURES, 'ts-shop');
const readFile = (file: string) => {
  try {
    return readFileSync(join(root, file), 'utf8');
  } catch {
    return undefined;
  }
};

beforeAll(async () => {
  index = await indexer().indexRepo(root);
  graph = new CodeGraph(index.nodes, index.edges);
});

describe('khớp từng ký tự', () => {
  it('mọi khối code trùng với file gốc (kèm code gọi trực tiếp)', () => {
    const r = extract(graph, 'method:src/services/orderService.ts#OrderService.create', opts(), { readFile });
    expect(r).toBeDefined();
    const found = blocks(r?.markdown ?? '');
    expect(found.length).toBe(r?.sections.length);
    expect(found.length).toBeGreaterThan(0);
    for (const b of found) expect(b.code).toBe(expectedSlice(readFile(b.file) ?? '', b.start, b.end));
    // create (13-17) và nextId (43) cùng file
    expect(found.map((b) => `${b.file}:${b.start}-${b.end}`)).toEqual(['src/services/orderService.ts:13-17', 'src/services/orderService.ts:43-43']);
  });

  it('file CRLF có BOM vẫn khớp từng ký tự (giữ \\r giữa các dòng)', () => {
    const r = extract(graph, 'file:src/utils/vietnamese.ts', opts({ scope: 'self' }), { readFile });
    const [b] = blocks(r?.markdown ?? '');
    const raw = readFile('src/utils/vietnamese.ts') ?? '';
    expect(raw.includes('\r\n')).toBe(true);
    expect(b?.code).toBe(expectedSlice(raw, b?.start ?? 0, b?.end ?? 0));
    expect(b?.code.charCodeAt(0)).not.toBe(0xfeff);
    expect(b?.code).toContain('\r\n');
  });

  it('code chứa ``` và ```` bên trong: hàng rào dài hơn, đọc lại đúng nguyên văn', async () => {
    const code = [
      'export function readme(): string {',
      '  return `',
      '```ts',
      'const a = 1;',
      '```',
      '````md',
      'lồng ````',
      '`;',
      '}',
      '',
      'export const other = () => "```";',
      '',
    ].join('\n');
    const file = await indexer().indexFile('docs/readme.ts', code);
    const g = new CodeGraph(file.nodes, file.edges);
    const r = extract(g, 'function:docs/readme.ts#readme', opts({ scope: 'self' }), { readFile: () => code });
    const md = r?.markdown ?? '';
    expect(md).toContain('`````ts\n');
    const [b] = blocks(md);
    expect(b?.code).toBe(expectedSlice(code, 1, 9));
    expect(fenceFor('a ``` b')).toBe('````');
    expect(fenceFor('không có')).toBe('```');
  });
});

describe('phạm vi và gộp', () => {
  it('chỉ đoạn này: không kèm hàm được gọi', () => {
    const r = extract(graph, 'method:src/services/orderService.ts#OrderService.create', opts({ scope: 'self' }), { readFile });
    expect(r?.sections.map((s) => `${s.startLine}-${s.endLine}`)).toEqual(['13-17']);
  });

  it('class: method nằm trong class không bị lặp lại', () => {
    const r = extract(graph, 'class:src/services/orderService.ts#OrderService', opts({ scope: 'self' }), { readFile });
    expect(r?.sections.length).toBe(1);
    const code = r?.sections[0]?.code ?? '';
    expect(code.split('async create').length).toBe(2);
  });

  it('gộp khoảng chồng nhau và liền kề', () => {
    expect(mergeRanges([[10, 20], [12, 15], [21, 25], [30, 31], [1, 3]])).toEqual([[1, 3], [10, 25], [30, 31]]);
  });

  it('route kèm hàm xử lý; toàn bộ phụ thuộc đi sâu hơn trực tiếp', () => {
    const route = index.nodes.find((n) => n.kind === 'route' && n.qualifiedName === 'POST /api/orders');
    expect(route).toBeDefined();
    const direct = extract(graph, route?.id ?? '', opts({ scope: 'direct' }), { readFile });
    const all = extract(graph, route?.id ?? '', opts({ scope: 'all' }), { readFile });
    expect(direct?.lines ?? 0).toBeGreaterThan(0);
    expect(all?.lines ?? 0).toBeGreaterThanOrEqual(direct?.lines ?? 0);
    // OrderService.create được gọi gián tiếp (qua controller hoặc trực tiếp) phải có trong "all"
    expect(all?.sections.some((s) => s.file === 'src/services/orderService.ts')).toBe(true);
    expect(direct?.markdown).toContain('## API liên quan (1)');
  });

  it('bảng DB: lấy schema và nơi đọc/ghi', () => {
    const r = extract(graph, 'table:orders', opts(), { readFile });
    expect(r?.sections.some((s) => s.file === 'prisma/schema.prisma')).toBe(true);
    expect(r?.markdown).toContain('## Schema bảng DB');
    // nơi đọc/ghi bảng được liệt kê
    const users = graph.incomingOf('table:orders').filter((e) => e.kind === 'reads' || e.kind === 'writes');
    expect(users.length).toBeGreaterThan(0);
    for (const e of users) expect(r?.markdown).toContain(`${e.evidence.file}:${e.evidence.line}`);
  });
});

describe('nội dung Markdown', () => {
  it('có tên, vị trí, nhánh/commit, nơi gọi, số dòng và token ghi rõ ước lượng', () => {
    const r = extract(graph, 'method:src/services/orderService.ts#OrderService.create', opts(), { readFile, branch: 'main', commit: 'abcdef1234567890' });
    const md = r?.markdown ?? '';
    expect(md).toContain('# Trích xuất: OrderService.create');
    expect(md).toContain('`src/services/orderService.ts:13-17`');
    expect(md).toContain('Nhánh: `main` · commit `abcdef123456`');
    expect(md).toContain('## Nơi gọi');
    expect(md).toContain('ước lượng');
    expect(r?.estimatedTokens).toBeGreaterThan(0);
    expect(Math.abs((r?.estimatedTokens ?? 0) - Math.ceil(md.length / 4))).toBeLessThan(5);
  });

  it('tắt nơi gọi thì không có mục nơi gọi', () => {
    const r = extract(graph, 'method:src/services/orderService.ts#OrderService.create', opts({ includeCallers: false }), { readFile });
    expect(r?.markdown).not.toContain('Nơi gọi');
  });

  it('preset "Cho AI" mở đầu bằng dòng yêu cầu để trống', () => {
    const md = extract(graph, 'function:src/clients/paymentClient.ts#refund', opts({ preset: 'ai' }), { readFile })?.markdown ?? '';
    expect(md.startsWith('## Yêu cầu\n\n\n\n---\n')).toBe(true);
  });

  it('preset "Cho sếp": liên kết trước, code để cuối', () => {
    const md = extract(graph, 'method:src/services/orderService.ts#OrderService.create', opts({ preset: 'boss' }), { readFile })?.markdown ?? '';
    expect(md.startsWith('# Tóm tắt: OrderService.create')).toBe(true);
    expect(md.indexOf('## API liên quan')).toBeLessThan(md.indexOf('## Phụ lục: code'));
    expect(md.indexOf('## Được gọi bởi')).toBeLessThan(md.indexOf('## Phụ lục: code'));
  });

  it('dùng nội dung chưa lưu do editor đưa vào', () => {
    const unsaved = (readFile('src/services/orderService.ts') ?? '').replace('this.orders.set(order.id, order);', 'this.orders.set(order.id, order); // CHƯA LƯU');
    const r = extract(graph, 'method:src/services/orderService.ts#OrderService.create', opts({ scope: 'self' }), {
      readFile: (f) => (f === 'src/services/orderService.ts' ? unsaved : readFile(f)),
    });
    expect(r?.markdown).toContain('// CHƯA LƯU');
  });

  it('file không đọc được thì ghi chú, không vỡ', () => {
    const r = extract(graph, 'method:src/services/orderService.ts#OrderService.create', opts(), { readFile: () => undefined });
    expect(r?.missing).toContain('src/services/orderService.ts');
    expect(r?.markdown).toContain('không đọc được');
  });
});

describe('cảnh báo khóa bí mật', () => {
  it('phát hiện khóa gán cứng, bỏ qua biến môi trường', async () => {
    const code = [
      'export function connect() {',
      '  const apiKey = "sk-live1234567890abcdefghijkl";',
      '  const fromEnv = process.env.API_KEY;',
      '  const password = "hunter2hunter2";',
      '  const url = "postgres://admin:s3cretpass@db.local:5432/app";',
      '  const aws = "AKIAIOSFODNN7EXAMPLE";',
      '  return [apiKey, fromEnv, password, url, aws];',
      '}',
      '',
    ].join('\n');
    const file = await indexer().indexFile('src/connect.ts', code);
    const g = new CodeGraph(file.nodes, file.edges);
    const r = extract(g, 'function:src/connect.ts#connect', opts({ scope: 'self' }), { readFile: () => code });
    const lines = r?.secrets.map((s) => s.line) ?? [];
    expect(lines).toContain(2);
    expect(lines).toContain(4);
    expect(lines).toContain(5);
    expect(lines).not.toContain(3);
    // chuỗi mẫu có chữ EXAMPLE được bỏ qua để tránh báo nhầm tài liệu
    expect(lines).not.toContain(6);
  });

  it('code bình thường không bị báo', () => {
    const r = extract(graph, 'class:src/services/orderService.ts#OrderService', opts({ scope: 'all' }), { readFile });
    expect(r?.secrets).toEqual([]);
  });
});
