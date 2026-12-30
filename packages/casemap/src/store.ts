import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { UserError } from './config.js';
import type { RunFile } from './types.js';

/** Saves a run as `<runs dir>/<run id>.json` and returns the path. */
export function saveRun(dir: string, run: RunFile): string {
  mkdirSync(dir, { recursive: true });
  let path = join(dir, `${run.id}.json`);
  for (let i = 2; existsSync(path); i++) path = join(dir, `${run.id}-${i}.json`);
  writeFileSync(path, JSON.stringify(run, null, 2) + '\n', 'utf8');
  return path;
}

/** Run files, oldest first (ids start with a timestamp). */
export function listRuns(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => join(dir, f));
}

export function readRun(path: string): RunFile {
  let data: Partial<RunFile>;
  try {
    data = JSON.parse(readFileSync(path, 'utf8')) as Partial<RunFile>;
  } catch (e) {
    if (e instanceof SyntaxError) throw new UserError(`${path} is not valid JSON (${e.message}); delete or restore it`);
    throw e;
  }
  if (typeof data !== 'object' || data === null || data.format !== 'casemap-run' || data.version !== 1) throw new UserError(`${path} is not a casemap run file`);
  // A hand-edited or truncated file: say so instead of failing later with a TypeError.
  const broken = (what: string): UserError => new UserError(`${path} is a damaged casemap run file (${what}); delete or restore it`);
  if (!Array.isArray(data.cases)) throw broken('"cases" is not a list');
  if (!Array.isArray(data.nodes)) throw broken('"nodes" is not a list');
  data.cases.forEach((c, i) => {
    if (typeof c !== 'object' || c === null || typeof c.id !== 'string') throw broken(`case ${i + 1} has no id`);
    if (!Array.isArray(c.attempts)) throw broken(`case ${c.id} has no list of attempts`);
  });
  const run = data as RunFile;
  // Runs saved before the "error" status existed: count errors so old and new runs compare fairly.
  for (const c of run.cases) {
    if (typeof c.errors === 'number') continue;
    const replied = c.attempts.filter((a) => !a.error);
    c.errors = c.attempts.length - replied.length;
    c.passes = replied.filter((a) => a.pass).length;
    c.passRate = replied.length ? c.passes / replied.length : 0;
    if (replied.length === 0) c.status = 'error';
    else c.status = c.passRate >= run.passThreshold - 1e-9 ? 'pass' : 'fail';
  }
  return run;
}

/**
 * Finds a run from what the user typed: "last", "prev" (the one before last),
 * a path, a label given with --label (the latest run with it), a run id, or the start of a run id.
 */
export function resolveRun(dir: string, ref: string): string {
  const runs = listRuns(dir);
  if (ref === 'last' || ref === 'prev') {
    const path = runs[runs.length - (ref === 'last' ? 1 : 2)];
    if (!path) throw new UserError(ref === 'last' ? `No runs in ${dir} yet` : 'Need at least two runs to compare');
    return path;
  }
  if (existsSync(ref)) return resolve(ref);
  const labelled = runs.filter((p) => {
    try {
      return readRun(p).label === ref;
    } catch {
      return false;
    }
  });
  if (labelled.length) return labelled[labelled.length - 1] as string;
  const matches = runs.filter((p) => p.slice(dir.length + 1).startsWith(ref));
  if (matches.length === 1) return matches[0] as string;
  if (matches.length > 1) throw new UserError(`"${ref}" matches ${matches.length} runs; give more of the id`);
  throw new UserError(`No run with id or label "${ref}" in ${dir} (see: casemap runs)`);
}
