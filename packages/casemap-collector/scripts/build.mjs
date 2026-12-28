// Bundles the collector (dist/collector.cjs) and the crash-fix queue (dist/queue.cjs), each one Node file with no dependencies.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');

const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'warning' };
await esbuild.build({ ...common, entryPoints: [join(pkg, 'src/main.ts')], outfile: join(pkg, 'dist', 'collector.cjs') });
// Used by .github/workflows/crash-fix.yml.
await esbuild.build({ ...common, entryPoints: [join(pkg, 'src/queue-cli.ts')], outfile: join(pkg, 'dist', 'queue.cjs') });
