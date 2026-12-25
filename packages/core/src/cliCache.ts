/*
 * Cache của CLI: lưu trạng thái quét (từng file đã parse) vào thư mục cache của người dùng, KHÔNG ghi vào repo.
 * Lần gọi sau chỉ đọc lại file có kích thước hoặc thời gian sửa khác đi; phần đồ thị (nối liên kết) vẫn tính lại.
 * Cache sai phiên bản CLI, hỏng, hay của thư mục khác thì bỏ qua và quét lại từ đầu.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { deserializeState, serializeState, type RepoState } from './indexer.js';

/** Cache không được dùng tới quá lâu thì xoá khi ghi cache mới. */
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;

export interface CliCache {
  dir: string;
  /** Phiên bản bản build CLI: đổi bản build thì cache cũ không dùng nữa (kết quả parse có thể khác). */
  toolVersion: string;
}

/**
 * Thư mục cache theo quy ước của hệ điều hành; `CODEMAP_CACHE_DIR` ghi đè.
 * Windows: %LOCALAPPDATA%\codemap\cache. macOS: ~/Library/Caches/codemap. Khác: $XDG_CACHE_HOME/codemap hoặc ~/.cache/codemap.
 */
export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  if (env.CODEMAP_CACHE_DIR) return env.CODEMAP_CACHE_DIR;
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'codemap', 'cache');
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'codemap');
  return join(env.XDG_CACHE_HOME ?? join(home, '.cache'), 'codemap');
}

/** Mỗi repo một file, tên theo băm đường dẫn tuyệt đối (không lộ tên thư mục trong tên file). */
export function cacheFileFor(dir: string, root: string): string {
  const key = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex').slice(0, 24);
  return join(dir, `${key}.json.gz`);
}

export function readCachedState(cache: CliCache, root: string): RepoState | undefined {
  try {
    const text = gunzipSync(readFileSync(cacheFileFor(cache.dir, root))).toString('utf8');
    const state = deserializeState(text, cache.toolVersion);
    return state && state.root === root ? state : undefined;
  } catch {
    return undefined;
  }
}

/** Ghi qua file tạm rồi đổi tên, để hai lệnh chạy cùng lúc không đọc phải file ghi dở. Lỗi ghi không làm hỏng lệnh. */
export function writeCachedState(cache: CliCache, state: RepoState): void {
  const file = cacheFileFor(cache.dir, state.root);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(cache.dir, { recursive: true });
    writeFileSync(tmp, gzipSync(serializeState(state, cache.toolVersion), { level: 1 }));
    renameSync(tmp, file);
    pruneOld(cache.dir, file);
  } catch {
    rmSync(tmp, { force: true });
  }
}

function pruneOld(dir: string, keep: string): void {
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (path === keep || !/\.json\.gz(\.\d+\.tmp)?$/.test(name)) continue;
    try {
      if (now - statSync(path).mtimeMs > MAX_AGE_MS) rmSync(path, { force: true });
    } catch {
      // file vừa bị lệnh khác xoá
    }
  }
}

/** Số file lấy lại từ cache (cùng đối tượng FileIndex với trạng thái trước). */
export function reusedCount(previous: RepoState | undefined, state: RepoState): number {
  if (!previous) return 0;
  let n = 0;
  for (const [path, file] of state.files) if (previous.files.get(path) === file) n++;
  return n;
}
