import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cacheFileFor, defaultCacheDir, readCachedState, reusedCount, writeCachedState } from '../src/cliCache.js';
import { buildIndex } from '../src/node.js';
import { indexer } from './helpers.js';

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});
function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

describe('cache của CLI', () => {
  it('thư mục cache theo hệ điều hành, CODEMAP_CACHE_DIR ghi đè', () => {
    expect(defaultCacheDir({ CODEMAP_CACHE_DIR: '/x/y' }, 'linux', '/home/a')).toBe('/x/y');
    expect(defaultCacheDir({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32', 'C:\\Users\\a')).toBe(join('C:\\Users\\a\\AppData\\Local', 'codemap', 'cache'));
    expect(defaultCacheDir({}, 'darwin', '/Users/a')).toBe(join('/Users/a', 'Library', 'Caches', 'codemap'));
    expect(defaultCacheDir({ XDG_CACHE_HOME: '/c' }, 'linux', '/home/a')).toBe(join('/c', 'codemap'));
    expect(defaultCacheDir({}, 'linux', '/home/a')).toBe(join('/home/a', '.cache', 'codemap'));
  });

  it('lần quét sau chỉ parse lại file đã đổi; sai phiên bản, khác repo hay file hỏng thì bỏ cache', async () => {
    const root = temp('codemap-cache-repo-');
    const dir = join(temp('codemap-cache-dir-'), 'nested');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/a.ts'), 'export function a() { return b(); }\nimport { b } from "./b";\n');
    writeFileSync(join(root, 'src/b.ts'), 'export function b() { return 1; }\n');
    writeFileSync(join(root, 'src/c.ts'), 'export function c() { return 2; }\n');
    const cache = { dir, toolVersion: 'cli:1' };

    const first = await indexer().scan(root);
    writeCachedState(cache, first);
    expect(existsSync(cacheFileFor(dir, root))).toBe(true);
    // Không ghi gì vào repo.
    expect(readdirSync(root)).toEqual(['src']);

    const previous = readCachedState(cache, root);
    expect(previous?.files.size).toBe(3);
    // Đổi b.ts (khác kích thước) và đẩy thời gian sửa đi để chắc chắn khác.
    writeFileSync(join(root, 'src/b.ts'), 'export function b() { return 10; }\n');
    const later = new Date(Date.now() + 5000);
    utimesSync(join(root, 'src/b.ts'), later, later);
    const second = await indexer().scan(root, previous ? { previous } : {});
    expect(reusedCount(previous, second)).toBe(2);
    expect(second.files.get('src/b.ts')).not.toBe(previous?.files.get('src/b.ts'));
    // Đồ thị vẫn nối đúng sau khi ghép phần cũ và phần mới.
    const index = buildIndex(second);
    expect(index.edges.some((e) => e.kind === 'calls' && e.from === 'function:src/a.ts#a' && e.to === 'function:src/b.ts#b')).toBe(true);

    expect(readCachedState({ dir, toolVersion: 'cli:2' }, root)).toBeUndefined();
    expect(readCachedState(cache, join(root, 'other'))).toBeUndefined();
    writeFileSync(cacheFileFor(dir, root), 'không phải gzip');
    expect(readCachedState(cache, root)).toBeUndefined();
  });
});
