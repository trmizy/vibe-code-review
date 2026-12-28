// Bundles the collector for Node (dist/collector.cjs) and for Cloudflare Workers (dist/worker.js),
// and the crash-fix queue (dist/queue.cjs). Each is one file with no dependencies.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');

const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'warning' };
await esbuild.build({ ...common, entryPoints: [join(pkg, 'src/main.ts')], outfile: join(pkg, 'dist', 'collector.cjs') });
// Cloudflare Workers: an ES module.
await esbuild.build({ ...common, format: 'esm', platform: 'neutral', target: 'es2022', entryPoints: [join(pkg, 'src/worker.ts')], outfile: join(pkg, 'dist', 'worker.js') });
// Used by .github/workflows/crash-fix.yml.
await esbuild.build({ ...common, entryPoints: [join(pkg, 'src/queue-cli.ts')], outfile: join(pkg, 'dist', 'queue.cjs') });
await esbuild.build({ ...common, entryPoints: [join(pkg, 'src/key-proxy-cli.ts')], outfile: join(pkg, 'dist', 'key-proxy.cjs') });
