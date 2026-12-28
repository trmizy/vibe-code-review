import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { UserError } from './config.js';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.casemap', '.next', '__pycache__', '.venv', 'venv']);

/**
 * One hash for the content of the given files and folders (folders are read recursively,
 * skipping node_modules, .git, build output and similar). Uncommitted edits count too.
 */
export function hashPaths(baseDir: string, paths: string[]): string {
  const files: string[] = [];
  for (const p of paths) {
    const full = resolve(baseDir, p);
    let st;
    try {
      st = statSync(full);
    } catch {
      throw new UserError(`fingerprint: ${p} does not exist (relative to ${baseDir})`);
    }
    if (st.isDirectory()) walk(full, files);
    else files.push(full);
  }
  const h = createHash('sha256');
  for (const f of [...new Set(files)].sort()) {
    h.update(relative(baseDir, f).replace(/\\/g, '/'));
    h.update('\0');
    h.update(readFileSync(f).toString('utf8').replace(/\r\n/g, '\n'));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 12);
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
}
