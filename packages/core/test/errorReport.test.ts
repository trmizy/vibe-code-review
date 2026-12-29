import { describe, expect, it } from 'vitest';
import { buildErrorReport, fnv64, scrubError } from '../src/errorReport.js';
import { isToExtensionMessage } from '../src/protocol.js';

const paths = [
  { path: 'C:\\Users\\An\\.vscode\\extensions\\trmizy.codemap-ai-context-0.1.6', as: '<codemap>' },
  { path: 'D:\\work\\secret-project', as: '<workspace>' },
  { path: 'C:\\Users\\An', as: '~' },
];

describe('error reports from the extension', () => {
  it('hide folders, file names, URIs, keys and emails', () => {
    const text = [
      "ENOENT: no such file or directory, open 'd:\\work\\secret-project\\src\\billing\\plan.ts'",
      'at parse (C:\\Users\\An\\.vscode\\extensions\\trmizy.codemap-ai-context-0.1.6\\dist\\extension.js:10:5)',
      'at E:\\other\\client\\app.py:3',
      'at /home/an/code/x.go:1',
      'cannot read src/billing/plan.ts or invoice.py',
      'at vscode-webview://abc123/index.html?id=1:2:3',
      'token=abcdef123456 sk-ant-api03-abcdefghijkl an@example.com',
    ].join('\n');
    const out = scrubError(text, paths);
    for (const leak of ['secret-project', 'billing', 'plan.ts', 'invoice.py', 'Users', 'client', '/home', 'abc123', 'abcdef123456', 'sk-ant', 'an@example.com']) {
      expect(out, leak).not.toContain(leak);
    }
    expect(out).toContain('<codemap>\\dist\\extension.js:10:5');
    expect(out).toContain('<workspace>');
    expect(out).toContain('<webview>');
  });

  it('build the report the collector expects, grouped by error and top frames', () => {
    const err = new TypeError("Cannot read properties of undefined (reading 'id') in D:\\work\\secret-project\\a.ts");
    err.stack = `TypeError: x\n    at layout (C:\\Users\\An\\.vscode\\extensions\\trmizy.codemap-ai-context-0.1.6\\dist\\extension.js:100:20)\n    at run (C:\\Users\\An\\.vscode\\extensions\\trmizy.codemap-ai-context-0.1.6\\dist\\extension.js:200:3)`;
    const r = buildErrorReport({ error: err, where: 'codemap.extract', version: '0.1.6', vscodeVersion: '1.96.2', platform: 'win32', arch: 'x64', paths });
    expect(r).toMatchObject({ schema: 1, kind: 'crash', product: 'codemap', casemap: 'codemap@0.1.6', command: 'codemap.extract', node: 'vscode@1.96.2', platform: 'win32' });
    expect(r.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(r)).not.toContain('secret-project');
    expect(r.error.stack).toContain('at layout (<codemap>\\dist\\extension.js:100:20)');
    // Same bug at other line numbers or from another workspace: same group.
    const again = new TypeError('other text');
    again.stack = err.stack.replace(':100:20', ':101:7');
    expect(buildErrorReport({ error: again, where: 'scan', version: '0.1.6', vscodeVersion: '1.97.0', platform: 'win32', arch: 'x64', paths: [paths[0] as { path: string; as: string }, { path: 'E:\\other', as: '<workspace>' }] }).fingerprint)
      .toBe(buildErrorReport({ error: err, where: 'codemap.extract', version: '0.1.6', vscodeVersion: '1.96.2', platform: 'win32', arch: 'x64', paths }).fingerprint);
    expect(fnv64('a')).not.toBe(fnv64('b'));
  });

  it('accept non-Error values and errors posted by the webview', () => {
    const r = buildErrorReport({ error: 'boom', where: 'webview', version: '0.1.6', vscodeVersion: '1', platform: 'darwin', arch: 'arm64', paths: [] });
    expect(r.error).toEqual({ name: 'Error', message: 'boom', stack: '' });
    expect(isToExtensionMessage({ type: 'clientError', name: 'TypeError', message: 'x', stack: 'at a' })).toBe(true);
    expect(isToExtensionMessage({ type: 'clientError', name: 'TypeError', message: 'x'.repeat(5000), stack: '' })).toBe(false);
  });
});
