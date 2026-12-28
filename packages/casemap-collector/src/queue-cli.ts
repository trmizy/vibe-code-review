import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findSecrets } from './key-proxy.js';
import { checkPatch, groupMeta, parseNameStatus, parseResult, pickNext, prBody, taskMarkdown, whyNot, type GroupMeta } from './queue.js';
import type { Group } from './core.js';

/**
 * Steps of .github/workflows/crash-fix.yml:
 *   next --out <dir>                 pick the next crash group, write task.md and meta.json
 *   result <result.json>             check the model's result file, print fixed=true|false, write <result.json>.note.txt
 *   check-patch < name-status        refuse a patch that touches what it must not
 *   pr-body <meta.json> <result.json> <out.md>
 *   mark <meta.json> <status> [<url>] [<note file>]
 *   scan <file>...                   fail if a file holds a secret (ANTHROPIC_API_KEY, COLLECTOR_ADMIN_TOKEN,
 *                                    one per line in SCAN_SECRETS_FILE) or secret-shaped text
 * Collector access comes from COLLECTOR_URL and COLLECTOR_ADMIN_TOKEN (never printed).
 */

function output(values: Record<string, string>): void {
  const file = process.env['GITHUB_OUTPUT'];
  const text = Object.entries(values).map(([k, v]) => `${k}=${v.replace(/[\r\n]+/g, ' ')}`).join('\n') + '\n';
  if (file) appendFileSync(file, text, 'utf8');
  process.stdout.write(text);
}

function collector(): { url: string; token: string } {
  const url = process.env['COLLECTOR_URL']?.replace(/\/+$/, '');
  const token = process.env['COLLECTOR_ADMIN_TOKEN'];
  if (!url || !token) throw new Error('Set COLLECTOR_URL and COLLECTOR_ADMIN_TOKEN (repository secrets)');
  if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) throw new Error('COLLECTOR_URL must be https (or http://localhost)');
  return { url, token };
}

async function call(path: string, init: RequestInit = {}): Promise<unknown> {
  const { url, token } = collector();
  const res = await fetch(`${url}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`collector answered ${res.status} for ${path}`);
  return res.json();
}

/** meta.json travels between jobs as an artifact; the fingerprint must match the one the first job picked. */
function readMeta(file: string): GroupMeta {
  const meta = JSON.parse(readFileSync(file, 'utf8')) as GroupMeta;
  const expected = process.env['EXPECT_FINGERPRINT'];
  if (expected && meta.fingerprint !== expected) throw new Error('meta.json does not belong to the group this run picked');
  if (!/^[0-9a-f]{8,64}$/.test(meta.fingerprint)) throw new Error('meta.json has no valid fingerprint');
  return meta;
}

function currentVersion(): string {
  return (JSON.parse(readFileSync('packages/casemap/package.json', 'utf8')) as { version: string }).version;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'next': {
      const out = rest[rest.indexOf('--out') + 1] ?? '.crash-task';
      const { groups } = (await call('/v1/groups?kind=crash')) as { groups: Group[] };
      const current = currentVersion();
      const minSources = Number(process.env['CRASH_FIX_MIN_SOURCES'] ?? 2) || 2;
      const g = pickNext(groups, { current, minSources });
      if (!g) {
        const reasons = new Map<string, number>();
        for (const x of groups) {
          const why = whyNot(x, { current, minSources }) ?? '?';
          reasons.set(why.replace(/\d+/g, 'N'), (reasons.get(why.replace(/\d+/g, 'N')) ?? 0) + 1);
        }
        process.stdout.write(`No crash group needs work (${groups.length} group(s): ${[...reasons].map(([k, n]) => `${n} ${k}`).join(', ') || 'none'}).\n`);
        output({ found: 'false' });
        return 0;
      }
      const meta = groupMeta(g, current);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'task.md'), taskMarkdown(g, current), 'utf8');
      writeFileSync(join(out, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
      process.stdout.write(`Next: group ${meta.fingerprint}, ${meta.count} report(s), versions ${meta.versions.join(', ')}.\n`);
      output({ found: 'true', fingerprint: meta.fingerprint, branch: meta.branch });
      return 0;
    }
    case 'result': {
      const file = rest[0] ?? '.crash-task/result.json';
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        writeFileSync(`${file}.note.txt`, 'The model wrote no result file.', 'utf8');
        output({ fixed: 'false' });
        return 0;
      }
      const r = parseResult(text);
      if (typeof r === 'string') {
        writeFileSync(`${file}.note.txt`, r, 'utf8');
        output({ fixed: 'false' });
        return 0;
      }
      writeFileSync(file, JSON.stringify(r, null, 2), 'utf8');
      writeFileSync(`${file}.note.txt`, r.fixed ? r.summary : r.cause, 'utf8');
      output({ fixed: String(r.fixed), reproduced: String(r.reproduced) });
      return 0;
    }
    case 'check-patch': {
      const problems = checkPatch(parseNameStatus(readFileSync(0, 'utf8')));
      for (const p of problems) process.stderr.write(`refused: ${p}\n`);
      return problems.length ? 1 : 0;
    }
    case 'pr-body': {
      const [metaFile, resultFile, out] = rest;
      if (!metaFile || !resultFile || !out) throw new Error('usage: pr-body <meta.json> <result.json> <out.md>');
      const r = parseResult(readFileSync(resultFile, 'utf8'));
      if (typeof r === 'string') throw new Error(r);
      writeFileSync(out, prBody(readMeta(metaFile), r), 'utf8');
      return 0;
    }
    case 'mark': {
      const [metaFile, status, url, noteFile] = rest;
      if (!metaFile || !status) throw new Error('usage: mark <meta.json> <status> [<url>] [<note file>]');
      const meta = readMeta(metaFile);
      const body: Record<string, string> = { fingerprint: meta.fingerprint, status, version: meta.current };
      if (url) body['url'] = url;
      if (noteFile) {
        try {
          body['note'] = readFileSync(noteFile, 'utf8').slice(0, 1000);
        } catch {
          // No note.
        }
      }
      await call('/v1/status', { method: 'POST', body: JSON.stringify(body) });
      process.stdout.write(`Marked ${meta.fingerprint} as ${status}.\n`);
      return 0;
    }
    case 'scan': {
      const exact = [process.env['ANTHROPIC_API_KEY'], process.env['COLLECTOR_ADMIN_TOKEN']].filter((x): x is string => Boolean(x));
      // A file only root can read, so the secrets need not sit in the environment of a runner process.
      // If it is named but cannot be read, refuse rather than pass files unchecked.
      const secretsFile = process.env['SCAN_SECRETS_FILE'];
      if (secretsFile) exact.push(...readFileSync(secretsFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
      let bad = 0;
      for (const f of rest) {
        let text = '';
        try {
          text = readFileSync(f, 'utf8');
        } catch {
          continue;
        }
        for (const what of findSecrets(text, exact)) {
          process.stderr.write(`refused: ${f} contains ${what}\n`);
          bad++;
        }
      }
      return bad ? 1 : 0;
    }
    default:
      process.stderr.write('usage: queue next|result|check-patch|pr-body|mark|scan ...\n');
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`queue: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
