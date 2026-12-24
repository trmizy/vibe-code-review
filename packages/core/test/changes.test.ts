import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodeGraph, findRoute, impactReport, routeNodes, STATIC_LIMITS_NOTE } from '../src/index.js';
import { analyzeChanges, buildIndex, parseDiffHunks, parseStatusZ, type ChangeReport } from '../src/node.js';
import { FIXTURES, indexer } from './helpers.js';

const base = mkdtempSync(join(tmpdir(), 'codemap-changes-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const FILES: Record<string, string> = {
  'src/math.ts': ['export function add(a: number, b: number): number {', '  return a + b;', '}', '', 'export function mul(a: number, b: number): number {', '  return a * b;', '}', ''].join('\n'),
  'src/calc.ts': [
    "import { add, mul } from './math';",
    '',
    'export function total(xs: number[]): number {',
    '  return xs.reduce((s, x) => add(s, x), 0);',
    '}',
    '',
    'export function product(xs: number[]): number {',
    '  return xs.reduce((s, x) => mul(s, x), 1);',
    '}',
    '',
  ].join('\n'),
  'src/api.ts': ["import { total } from './calc';", '', 'export function handler(body: number[]) {', '  return total(body);', '}', ''].join('\n'),
  'test/calc.test.ts': ["import { total } from '../src/calc';", '', 'export function testTotal() {', '  return total([1, 2]);', '}', ''].join('\n'),
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
}

let counter = 0;
function repo(commit = true): string {
  const dir = join(base, `r${counter++}`);
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, 'init', '-q');
  if (commit) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
  }
  return dir;
}

async function analyze(dir: string): Promise<ChangeReport> {
  const state = await indexer().scan(dir);
  return analyzeChanges(indexer(), state, dir);
}

const ids = (r: ChangeReport, change?: 'modified' | 'added') => r.changed.filter((c) => !change || c.change === change).map((c) => c.id).sort();

describe('đọc output git', () => {
  it('hunk -U0, kể cả chỉ xoá dòng', () => {
    const diff = ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -2 +2 @@', '-a', '+b', '@@ -10,2 +9,0 @@', '-c', '-d', '@@ -20,0 +19,3 @@', '+e'].join('\n');
    expect(parseDiffHunks(diff).get('x.ts')).toEqual([[2, 2], [9, 10], [19, 21]]);
  });
  it('status -z có đổi tên', () => {
    expect(parseStatusZ(' M a.ts\0R  new.ts\0old.ts\0?? n.ts\0')).toEqual([
      { path: 'a.ts', x: ' ', y: 'M' },
      { path: 'new.ts', oldPath: 'old.ts', x: 'R', y: ' ' },
      { path: 'n.ts', x: '?', y: '?' },
    ]);
  });
});

describe('vừa sửa (repo git tạm)', () => {
  beforeAll(() => {
    execFileSync('git', ['--version']);
  });

  it('không đổi gì: báo cáo rỗng', async () => {
    const r = await analyze(repo());
    expect(r.status).toBe('ok');
    expect(r.changed).toEqual([]);
    expect(r.deleted).toEqual([]);
  });

  it('sửa thân hàm: chỉ hàm đó bị đánh dấu, ảnh hưởng tới nơi gọi và test', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'src/math.ts'), FILES['src/math.ts']?.replace('return a + b;', 'return a + b + 0;') ?? '');
    const r = await analyze(dir);
    expect(ids(r)).toEqual(['function:src/math.ts#add']);
    expect(r.changed[0]?.change).toBe('modified');
    const index = buildIndex(await indexer().scan(dir));
    const report = impactReport(new CodeGraph(index.nodes, index.edges), ids(r));
    const affected = report.certain.map((e) => e.node.id);
    expect(affected).toContain('function:src/calc.ts#total');
    expect(affected).toContain('function:src/api.ts#handler');
    expect(report.certain.find((e) => e.node.id === 'function:test/calc.test.ts#testTotal')?.category).toBe('test');
    // ghi rõ đi qua hàm nào
    expect(report.certain.find((e) => e.node.id === 'function:src/api.ts#handler')?.chain).toEqual([
      'function:src/api.ts#handler',
      'function:src/calc.ts#total',
      'function:src/math.ts#add',
    ]);
    expect(affected).not.toContain('function:src/calc.ts#product');
  });

  it('đổi tên mà chưa sửa nơi gọi: báo tên cũ bị xoá và nơi còn gọi', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'src/math.ts'), FILES['src/math.ts']?.replace('function add(', 'function sum(') ?? '');
    const r = await analyze(dir);
    expect(ids(r, 'added')).toEqual(['function:src/math.ts#sum']);
    expect(r.deleted.map((d) => d.qualifiedName)).toEqual(['add']);
    expect(r.deleted[0]?.stillCalledBy).toEqual([{ id: 'function:src/calc.ts#total', file: 'src/calc.ts', line: 4 }]);
  });

  it('xoá hàm và sửa luôn nơi gọi: không còn ai gọi', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'src/math.ts'), FILES['src/math.ts']?.split('\n').slice(4).join('\n') ?? '');
    writeFileSync(join(dir, 'src/calc.ts'), FILES['src/calc.ts']?.replace("import { add, mul } from './math';", "import { mul } from './math';").replace('add(s, x)', 's + x') ?? '');
    const r = await analyze(dir);
    expect(r.deleted.map((d) => d.qualifiedName)).toEqual(['add']);
    expect(r.deleted[0]?.stillCalledBy).toEqual([]);
    expect(ids(r, 'modified')).toContain('function:src/calc.ts#total');
  });

  it('xoá cả file: mọi hàm trong đó bị xoá, nơi gọi được liệt kê', async () => {
    const dir = repo();
    unlinkSync(join(dir, 'src/calc.ts'));
    const r = await analyze(dir);
    expect(r.files.find((f) => f.path === 'src/calc.ts')?.status).toBe('deleted');
    expect(r.deleted.map((d) => d.qualifiedName).sort()).toEqual(['product', 'total']);
    const total = r.deleted.find((d) => d.qualifiedName === 'total');
    expect(total?.stillCalledBy.map((c) => c.file).sort()).toEqual(['src/api.ts', 'test/calc.test.ts']);
  });

  it('thêm file mới chưa track: file và hàm trong đó là mới', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'src/report.ts'), "import { total } from './calc';\n\nexport function report(xs: number[]) {\n  return `Tổng: ${total(xs)}`;\n}\n");
    const r = await analyze(dir);
    expect(r.files.find((f) => f.path === 'src/report.ts')?.status).toBe('untracked');
    expect(ids(r, 'added')).toEqual(['file:src/report.ts', 'function:src/report.ts#report']);
    expect(r.deleted).toEqual([]);
  });

  it('repo chưa có commit nào: mọi file là mới', async () => {
    const r = await analyze(repo(false));
    expect(r.status).toBe('ok');
    expect(r.noCommits).toBe(true);
    expect(r.files.length).toBe(4);
    expect(ids(r, 'added')).toContain('function:src/math.ts#add');
    expect(r.deleted).toEqual([]);
  });

  it('thư mục không phải git', async () => {
    const dir = join(base, 'plain');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1;\n');
    const r = await analyze(dir);
    expect(r.status).toBe('not-git');
    expect(r.message).toBeTruthy();
  });

  it('thư mục con của repo: đường dẫn tính theo thư mục con', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'src/math.ts'), FILES['src/math.ts']?.replace('return a * b;', 'return b * a;') ?? '');
    const sub = join(dir, 'src');
    const r = await analyze(sub);
    expect(ids(r)).toEqual(['function:math.ts#mul']);
  });

  it('không chạy chương trình ngoài qua cấu hình repo (fsmonitor, diff ngoài)', async () => {
    const dir = repo();
    const marker = join(dir, 'pwned.txt');
    git(dir, 'config', 'core.fsmonitor', `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, '/')}', 'x')"`);
    git(dir, 'config', 'diff.external', `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, '/')}', 'x')"`);
    writeFileSync(join(dir, 'src/math.ts'), FILES['src/math.ts']?.replace('return a + b;', 'return b + a;') ?? '');
    const r = await analyze(dir);
    expect(r.status).toBe('ok');
    expect(() => execFileSync('node', ['-e', `require('fs').statSync(${JSON.stringify(marker)})`], { stdio: 'ignore' })).toThrow();
  });
});

describe('ảnh hưởng và chỉ đường trên fixture', () => {
  let graph: CodeGraph;
  beforeAll(async () => {
    const index = await indexer().indexRepo(join(FIXTURES, 'py-shop'));
    graph = new CodeGraph(index.nodes, index.edges);
  });

  it('tách phần dựa trên liên kết suy đoán', () => {
    const report = impactReport(graph, ['method:models.py#Order.to_dict']);
    // OrderService.find_all -> to_dict là liên kết suy đoán (xem expected.json)
    expect(report.inferred.map((e) => e.node.id)).toContain('method:services/order_service.py#OrderService.find_all');
    expect(report.certain.map((e) => e.node.id)).not.toContain('method:services/order_service.py#OrderService.find_all');
    expect(report.counts.inferred).toBe(report.inferred.length);
    expect(STATIC_LIMITS_NOTE).not.toMatch(/an toàn/i);
  });

  it('chỉ đường xuôi, và thử chiều ngược khi không có đường', () => {
    const route = graph.nodes.find((n) => n.kind === 'route' && n.qualifiedName === 'POST /api/orders');
    const forward = findRoute(graph, route?.id ?? '', 'method:models.py#Order.to_dict');
    expect(forward.direction).toBe('forward');
    expect(routeNodes(forward.steps)[0]).toBe(route?.id);
    expect(routeNodes(forward.steps)).toEqual([route?.id, 'function:routes/orders.py#orders', 'method:services/order_service.py#OrderService.create', 'method:models.py#Order.to_dict']);
    expect(forward.inferred).toBe(false);
    const reverse = findRoute(graph, 'method:models.py#Order.to_dict', route?.id ?? '');
    expect(reverse.direction).toBe('reverse');
    const none = findRoute(graph, 'function:utils/vi.py#bo_dau', 'function:catalog/views.py#archive');
    expect(none).toEqual({ direction: 'none', steps: [], inferred: false });
  });
});
