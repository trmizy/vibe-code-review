import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { buildErrorReport, L, type ErrorReport } from '@codemap/core';

/**
 * Error reports to CodeMap's maintainers, only with the user's consent:
 * - never while VS Code telemetry is off (telemetry.telemetryLevel);
 * - setting codemap.errorReports: "ask" (default: ask once per session, on the first error),
 *   "always" or "never".
 * A report holds the CodeMap and VS Code versions, the platform, where the error happened and the
 * error with folders, file names, keys and emails removed (see core/src/errorReport.ts). Never code,
 * file names or the workspace name. The user can read a report before it goes.
 */

const COLLECTOR = 'https://casemap-collector.trmizy-casemap-collector.workers.dev/v1/reports';
const MAX_PER_SESSION = 5;

type Mode = 'ask' | 'always' | 'never';

let context: vscode.ExtensionContext | undefined;
let output: vscode.OutputChannel | undefined;
const seen = new Set<string>();
let sent = 0;
let askedThisSession = false;
let asking = false;

export function initErrorReports(ctx: vscode.ExtensionContext): void {
  context = ctx;
}

function mode(): Mode {
  const v = vscode.workspace.getConfiguration('codemap').get<string>('errorReports');
  return v === 'always' || v === 'never' ? v : 'ask';
}

function channel(): vscode.OutputChannel {
  output ??= vscode.window.createOutputChannel('CodeMap');
  return output;
}

function build(err: unknown, where: string): ErrorReport {
  const ext = context?.extension;
  const paths = [
    ...(context ? [{ path: context.extensionUri.fsPath, as: '<codemap>' }] : []),
    ...(vscode.workspace.workspaceFolders ?? []).map((f) => ({ path: f.uri.fsPath, as: '<workspace>' })),
    { path: homedir(), as: '~' },
  ];
  return buildErrorReport({
    error: err,
    where,
    version: (ext?.packageJSON as { version?: string } | undefined)?.version ?? '?',
    vscodeVersion: vscode.version,
    platform: process.platform,
    arch: process.arch,
    paths,
  });
}

/** Records an unexpected error; sends a report if the user agrees. Never throws. */
export function reportError(err: unknown, where: string): void {
  try {
    void handle(err, where);
  } catch {
    // Reporting must never break the extension.
  }
}

async function handle(err: unknown, where: string): Promise<void> {
  if (!vscode.env.isTelemetryEnabled) return;
  const m = mode();
  if (m === 'never' || sent >= MAX_PER_SESSION) return;
  const report = build(err, where);
  if (seen.has(report.fingerprint)) return;
  seen.add(report.fingerprint);
  if (m === 'always') return send(report);
  if (askedThisSession || asking) return;
  asking = true;
  try {
    const answer = await ask(report);
    askedThisSession = true;
    if (answer === 'send') await send(report);
    if (answer === 'always') {
      await vscode.workspace.getConfiguration('codemap').update('errorReports', 'always', vscode.ConfigurationTarget.Global);
      await send(report);
    }
    if (answer === 'never') await vscode.workspace.getConfiguration('codemap').update('errorReports', 'never', vscode.ConfigurationTarget.Global);
  } finally {
    asking = false;
  }
}

async function ask(report: ErrorReport): Promise<'send' | 'always' | 'never' | undefined> {
  const send = L('Gửi', 'Send');
  const always = L('Luôn gửi', 'Always send');
  const never = L('Không gửi nữa', "Don't send");
  const show = L('Xem nội dung', 'Show report');
  const text = L(
    `CodeMap gặp lỗi (${report.error.name}). Gửi báo cáo lỗi cho tác giả để sửa? Báo cáo gồm phiên bản, hệ điều hành và lỗi đã xoá thư mục, tên file; không có code.`,
    `CodeMap hit an error (${report.error.name}). Send an error report to its author? It holds the versions, the platform and the error with folders and file names removed; no code.`,
  );
  for (;;) {
    const picked = await vscode.window.showWarningMessage(text, send, always, never, show);
    if (picked === show) {
      const ch = channel();
      ch.appendLine(L('Báo cáo lỗi sẽ được gửi (nếu bạn đồng ý):', 'Error report that would be sent (if you agree):'));
      ch.appendLine(JSON.stringify(report, null, 2));
      ch.show(true);
      continue;
    }
    return picked === send ? 'send' : picked === always ? 'always' : picked === never ? 'never' : undefined;
  }
}

async function send(report: ErrorReport): Promise<void> {
  sent++;
  try {
    const res = await fetch(COLLECTOR, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(5000),
    });
    const id = res.ok ? ((await res.json()) as { id?: unknown }).id : undefined;
    channel().appendLine(res.ok
      ? L(`Đã gửi báo cáo lỗi ${String(id)}. Cảm ơn bạn.`, `Sent error report ${String(id)}. Thank you.`)
      : L(`Không gửi được báo cáo lỗi (HTTP ${res.status}).`, `Could not send the error report (HTTP ${res.status}).`));
  } catch (e) {
    channel().appendLine(L('Không gửi được báo cáo lỗi: ', 'Could not send the error report: ') + (e instanceof Error ? e.message : String(e)));
  }
}

/** Wraps a command so an unexpected error is shown and offered as a report. */
export function guarded<A extends unknown[]>(where: string, fn: (...args: A) => unknown): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await fn(...args);
    } catch (err) {
      void vscode.window.showErrorMessage(`CodeMap: ${err instanceof Error ? err.message : String(err)}`);
      reportError(err, where);
    }
  };
}
