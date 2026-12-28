import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { groupReports, type Group, type GroupStatus, type Store, type StoredReport } from './core.js';

/**
 * Reports in one JSONL file per day, statuses in status.json, everything also kept in memory.
 * For the Node server (Docker, a VPS). Fine for thousands of reports, not for millions.
 */
export class FileStore implements Store {
  private readonly reports: StoredReport[] = [];
  private readonly status = new Map<string, GroupStatus>();

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(dir).filter((n) => /^reports-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()) {
      for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          this.reports.push(JSON.parse(line) as StoredReport);
        } catch {
          // A torn last line after a crash: skip it.
        }
      }
    }
    const statusFile = join(dir, 'status.json');
    if (existsSync(statusFile)) {
      try {
        for (const [fp, st] of Object.entries(JSON.parse(readFileSync(statusFile, 'utf8')) as Record<string, GroupStatus>)) this.status.set(fp, st);
      } catch {
        // Unreadable status file: start without statuses rather than refuse to run.
      }
    }
  }

  get count(): number {
    return this.reports.length;
  }

  add(r: StoredReport): Promise<void> {
    appendFileSync(join(this.dir, `reports-${r.receivedAt.slice(0, 10)}.jsonl`), JSON.stringify(r) + '\n', 'utf8');
    this.reports.push(r);
    return Promise.resolve();
  }

  list(kind: string | null, fingerprint: string | null, limit: number): Promise<StoredReport[]> {
    return Promise.resolve(this.reports.filter((r) => (!kind || r.kind === kind) && (!fingerprint || r.fingerprint === fingerprint)).slice(-limit).reverse());
  }

  groups(kind: string | null): Promise<Group[]> {
    return Promise.resolve(groupReports(this.reports, this.status, kind));
  }

  setStatus(fingerprint: string, value: GroupStatus): Promise<void> {
    this.status.set(fingerprint, value);
    const file = join(this.dir, 'status.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(this.status), null, 2), 'utf8');
    renameSync(`${file}.tmp`, file);
    return Promise.resolve();
  }

  countDay(day: string): Promise<number> {
    return Promise.resolve(this.reports.filter((r) => r.receivedAt.startsWith(day)).length);
  }

  countSource(source: string, since: string): Promise<number> {
    let n = 0;
    for (let i = this.reports.length - 1; i >= 0; i--) {
      const r = this.reports[i] as StoredReport;
      if (r.receivedAt < since) break;
      if (r.source === source) n++;
    }
    return Promise.resolve(n);
  }
}
