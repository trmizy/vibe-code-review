// Bundles the casemap CLI into one Node file (dist/casemap.cjs) that runs without node_modules.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');

await esbuild.build({
  entryPoints: [join(pkg, 'src/cli.ts')],
  outfile: join(pkg, 'dist', 'casemap.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  logLevel: 'warning',
  banner: { js: '#!/usr/bin/env node' },
});
