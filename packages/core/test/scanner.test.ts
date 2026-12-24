import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { looksMinified, scanRepo } from '../src/node.js';
import { indexer } from './helpers.js';

const EXT = new Set(['.ts', '.js', '.py']);
let root: string;

function put(rel: string, content: string | Buffer): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'codemap-scan-'));
  put('.gitignore', 'generated/\n*.gen.ts\n!keep.gen.ts\n');
  put('src/a.ts', 'export const a = 1;');
  put('src/keep.gen.ts', 'export const k = 1;');
  put('src/skip.gen.ts', 'export const s = 1;');
  put('src/nested/.gitignore', 'local.ts\n');
  put('src/nested/local.ts', 'x');
  put('src/nested/ok.ts', 'x');
  put('generated/client.ts', 'x');
  put('node_modules/lib/index.js', 'x');
  put('packages/app/node_modules/x/index.js', 'x');
  put('dist/app.js', 'x');
  put('build/out.js', 'x');
  put('__pycache__/m.py', 'x');
  put('myenv/pyvenv.cfg', 'home = /usr');
  put('myenv/lib/site.py', 'x');
  put('.env', 'SECRET=1');
  put('.env.production', 'SECRET=2');
  put('src/jquery.min.js', 'x');
  put('src/packed.js', `var a=1;${'x=1;'.repeat(2000)}`);
  put('src/huge.ts', `// ${'a'.repeat(700 * 1024)}`);
  put('src/image.ts', Buffer.from([0x89, 0x50, 0x00, 0x01]));
  put('README.md', '# không phải code');
  put('src/types.d.ts', 'declare const x: number;');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('scanRepo', () => {
  it('chỉ lấy file nguồn hợp lệ', async () => {
    const result = await scanRepo(root, { extensions: EXT });
    expect(result.files.map((f) => f.path).sort()).toEqual(['src/a.ts', 'src/keep.gen.ts', 'src/nested/ok.ts']);
  });

  it('báo danh sách bị bỏ qua kèm lý do', async () => {
    const result = await scanRepo(root, { extensions: EXT });
    const byPath = Object.fromEntries(result.skipped.map((s) => [s.path, s.reason]));
    expect(byPath).toEqual({
      '.env': 'env-file',
      '.env.production': 'env-file',
      __pycache__: 'ignored-dir',
      build: 'ignored-dir',
      dist: 'ignored-dir',
      generated: 'gitignore',
      myenv: 'ignored-dir',
      node_modules: 'ignored-dir',
      'packages/app/node_modules': 'ignored-dir',
      'src/huge.ts': 'too-large',
      'src/image.ts': 'binary',
      'src/jquery.min.js': 'minified',
      'src/nested/local.ts': 'gitignore',
      'src/packed.js': 'minified',
      'src/skip.gen.ts': 'gitignore',
    });
  });

  it('không theo symlink', async () => {
    let created = false;
    try {
      symlinkSync(join(root, 'src'), join(root, 'loop'), 'junction');
      created = true;
    } catch {
      // Không tạo được symlink (quyền trên Windows): bỏ qua phần kiểm tra này nhưng ghi rõ.
    }
    const result = await scanRepo(root, { extensions: EXT });
    if (created) {
      expect(result.files.some((f) => f.path.startsWith('loop/'))).toBe(false);
      rmSync(join(root, 'loop'), { recursive: true, force: true });
    } else {
      console.warn('[scanner.test] Không tạo được symlink, bỏ qua kiểm tra symlink trên máy này.');
    }
  });

  it('một file sai cú pháp không làm hỏng cả lần quét', async () => {
    put('broken/bad.ts', 'export function x( {{{{');
    put('broken/good.ts', 'export function good() {}');
    const index = await indexer().indexRepo(join(root, 'broken'));
    expect(index.files.sort()).toEqual(['bad.ts', 'good.ts']);
    expect(index.nodes.some((n) => n.qualifiedName === 'good')).toBe(true);
    expect(index.problems.map((p) => p.file)).toEqual(['bad.ts']);
  });
});

describe('looksMinified', () => {
  it('nhận code minify, không nhận code thường', () => {
    expect(looksMinified(`!function(){${'a();'.repeat(1000)}}()`)).toBe(true);
    expect(looksMinified(Array.from({ length: 500 }, (_, i) => `const v${i} = ${i};`).join('\n'))).toBe(false);
  });
});

describe('quét tăng dần và cache', () => {
  it('chỉ parse lại file đã đổi; cache ghi/đọc lại được', async () => {
    const { serializeState, deserializeState, buildIndex } = await import('../src/node.js');
    const { utimesSync } = await import('node:fs');
    put('inc/a.ts', 'export function a() { return b(); }\nimport { b } from "./b";');
    put('inc/b.ts', 'export function b() {}');
    const dir = join(root, 'inc');
    const first = await indexer().scan(dir);
    const restored = deserializeState(serializeState(first, 'test'), 'test');
    expect(restored).toBeDefined();
    expect(deserializeState(serializeState(first, 'test'), 'other-version')).toBeUndefined();
    put('inc/b.ts', 'export function b() {}\nexport function c() {}');
    utimesSync(join(dir, 'b.ts'), new Date(), new Date(Date.now() + 5000));
    const second = await indexer().scan(dir, restored ? { previous: restored } : {});
    expect(second.files.get('a.ts')).toBe(restored?.files.get('a.ts')); // dùng lại nguyên object
    expect(second.files.get('b.ts')?.nodes.map((n) => n.qualifiedName)).toEqual(['b.ts', 'b', 'c']);
    const index = buildIndex(second);
    expect(index.edges.some((e) => e.from === 'function:a.ts#a' && e.to === 'function:b.ts#b')).toBe(true);
  });
});
