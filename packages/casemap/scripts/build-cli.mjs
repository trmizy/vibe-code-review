// Bundles the casemap CLI into one Node file (dist/casemap.cjs) that runs without node_modules.
// CASEMAP_BUILTIN_REPORT_URL, when set (the release workflow sets it), is the collector that
// CASEMAP_REPORT=on and `casemap feedback` send to. It must be https.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');
const reportUrl = process.env.CASEMAP_BUILTIN_REPORT_URL?.trim() ?? '';
if (reportUrl && !reportUrl.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(reportUrl)) {
  throw new Error('CASEMAP_BUILTIN_REPORT_URL must start with https://');
}

await esbuild.build({
  entryPoints: [join(pkg, 'src/cli.ts')],
  outfile: join(pkg, 'dist', 'casemap.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  logLevel: 'warning',
  banner: { js: '#!/usr/bin/env node' },
  define: { CASEMAP_BUILTIN_REPORT_URL: JSON.stringify(reportUrl) },
});
