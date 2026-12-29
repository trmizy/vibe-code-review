/**
 * Error reports from the CodeMap extension, built without any VS Code or Node API so the
 * webview, the extension and the tests share them.
 *
 * A report holds the CodeMap and VS Code versions, the platform, where the error happened
 * ("scan", "extract", "webview", a command id) and the error, with folders, file names, keys and
 * email addresses removed. Never code, file names or the workspace name. The extension sends one
 * only with the user's consent (setting codemap.errorReports, and VS Code telemetry on).
 */

export interface ErrorReport {
  schema: 1;
  kind: 'crash';
  product: 'codemap';
  /** "codemap@<version>" (the collector's version field). */
  casemap: string;
  /** Where it happened: "scan", "extract", "webview", or a command id. */
  command: string;
  /** "vscode@<version>". */
  node: string;
  platform: string;
  arch: string;
  /** Groups the same bug: a hash of the error type and its top frames. */
  fingerprint: string;
  error: { name: string; message: string; stack: string };
}

export interface ErrorReportInput {
  error: unknown;
  where: string;
  version: string;
  vscodeVersion: string;
  platform: string;
  arch: string;
  /** Folders to hide: the extension's install folder first, then workspace folders and home. */
  paths: { path: string; as: string }[];
}

const MAX_MESSAGE = 1000;
const MAX_STACK = 3000;
const MAX_FRAMES = 15;

/** Removes folders, file names, URIs, keys and email addresses from an error text. */
export function scrubError(text: string, paths: { path: string; as: string }[]): string {
  let out = text;
  for (const { path, as } of paths) {
    if (!path || path.length < 3) continue;
    const forms = new Set([path, path.replace(/\\/g, '/'), path.replace(/\//g, '\\')]);
    for (const f of [...forms]) {
      // Drive letters may come in either case (c:\ and C:\).
      const d = f.charAt(0);
      if (/^[A-Za-z]:/.test(f)) forms.add((d === d.toUpperCase() ? d.toLowerCase() : d.toUpperCase()) + f.slice(1));
    }
    for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.split(f).join(as);
    // Inside the extension's own folder the rest of the path is CodeMap's file; elsewhere it is the user's.
    if (as !== '<codemap>') out = out.split(as).map((part, i) => (i === 0 ? part : part.replace(/^[\\/][^\s'"():]*/, '/<file>'))).join(as);
  }
  return out
    // Webview and file URIs (they carry folder names).
    .replace(/\bvscode-webview:\/\/[^\s)'"]+/g, '<webview>')
    .replace(/\bvscode-(?:file|resource):\/\/[^\s)'"]+/g, '<file>')
    .replace(/\bfile:\/\/\/?[^\s)'"]+/g, '<file>')
    // Any other absolute path: C:\..., \\server\..., /home/..., /Users/...
    .replace(/(?:\b[A-Za-z]:[\\/]|\\\\)[^\s'"():*?<>|]+/g, '<path>')
    .replace(/(?<![\w.>])\/(?:home|Users|root|mnt|var|tmp|opt|srv|workspaces?)\/[^\s'"():]+/g, '<path>')
    // Relative file names such as src/billing/plan.ts (not the frames inside <codemap>).
    .replace(/(?<![\w.\-\\/>])[\w.-]+(?:[\\/][\w.-]+)+\.[A-Za-z][A-Za-z0-9]{0,5}\b/g, '<file>')
    .replace(/(?<![\w.\-\\/>])[\w-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|java|cs|php|rb|rs|cpp|cc|hpp|h|c|vue|svelte|sql|json|ya?ml|md|toml)\b/g, '<file>')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, '<secret>')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1<secret>')
    .replace(/((?:api[_-]?key|token|password|secret)["'\s:=]+)[^\s"',;]{6,}/gi, '$1<secret>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
}

/** 64-bit FNV-1a over UTF-16 code units, as 16 hex characters (no crypto API needed). */
export function fnv64(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) h = BigInt.asUintN(64, (h ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
  return h.toString(16).padStart(16, '0');
}

function asError(e: unknown): { name: string; message: string; stack: string } {
  if (e instanceof Error) return { name: e.name || 'Error', message: e.message, stack: e.stack ?? '' };
  if (typeof e === 'object' && e !== null) {
    const o = e as Record<string, unknown>;
    if (typeof o['message'] === 'string') {
      return { name: typeof o['name'] === 'string' ? o['name'] : 'Error', message: o['message'], stack: typeof o['stack'] === 'string' ? o['stack'] : '' };
    }
  }
  return { name: 'Error', message: String(e), stack: '' };
}

export function buildErrorReport(input: ErrorReportInput): ErrorReport {
  const e = asError(input.error);
  const name = scrubError(e.name, input.paths).slice(0, 100);
  const message = scrubError(e.message, input.paths).slice(0, MAX_MESSAGE);
  const lines = scrubError(e.stack, input.paths).split('\n');
  const frames = lines.filter((l) => l.trim().startsWith('at '));
  const stack = [lines[0] && !lines[0].trim().startsWith('at ') ? `${name}: ${message}`.slice(0, 300) : '', ...frames.slice(0, MAX_FRAMES)]
    .filter(Boolean).join('\n').slice(0, MAX_STACK);
  const top = frames.slice(0, 4).map((l) => l.replace(/:\d+:\d+\)?\s*$/, '').trim());
  const where = input.where.replace(/[^\w.:-]/g, '').slice(0, 40) || 'unknown';
  return {
    schema: 1,
    kind: 'crash',
    product: 'codemap',
    casemap: `codemap@${input.version}`.slice(0, 60),
    command: where,
    node: `vscode@${input.vscodeVersion}`.slice(0, 60),
    platform: input.platform.slice(0, 20),
    arch: input.arch.slice(0, 20),
    fingerprint: fnv64(`codemap\n${name}\n${top.length ? top.join('\n') : `${where}\n${message.replace(/\d+/g, 'N').slice(0, 200)}`}`),
    error: { name, message, stack },
  };
}
