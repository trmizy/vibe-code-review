// Bundle extension (Node, CommonJS) và webview (trình duyệt, IIFE) vào packages/extension/dist.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

/** @type {import('esbuild').BuildOptions[]} */
const configs = [
  {
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode'],
    // Bundle cjs luôn có `require`, nhánh dùng import.meta không bao giờ chạy.
    logOverride: { 'empty-import-meta': 'silent' },
    sourcemap: !production,
    minify: production,
  },
  {
    entryPoints: ['../webview/src/main.ts'],
    outfile: 'dist/webview.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    sourcemap: !production,
    minify: production,
  },
];

// Grammar tree-sitter (WASM) và CSS của webview được chép nguyên vào dist.
const WASM_FILES = [
  'tree-sitter.wasm',
  'tree-sitter-typescript.wasm',
  'tree-sitter-tsx.wasm',
  'tree-sitter-javascript.wasm',
  'tree-sitter-python.wasm',
  'tree-sitter-go.wasm',
  'tree-sitter-java.wasm',
  'tree-sitter-c-sharp.wasm',
  'tree-sitter-php.wasm',
  'tree-sitter-ruby.wasm',
  'tree-sitter-rust.wasm',
  'tree-sitter-cpp.wasm',
];
// Kotlin, Dart: không có trong @vscode/tree-sitter-wasm, lấy từ gói tree-sitter-wasms.
const EXTRA_WASM_FILES = ['tree-sitter-kotlin.wasm', 'tree-sitter-dart.wasm'];
function copyAssets() {
  const require = createRequire(join(process.cwd(), '../core/package.json'));
  const wasmDir = dirname(require.resolve('@vscode/tree-sitter-wasm'));
  mkdirSync('dist/wasm', { recursive: true });
  for (const f of WASM_FILES) copyFileSync(join(wasmDir, f), join('dist/wasm', f));
  const extraDir = join(dirname(require.resolve('tree-sitter-wasms/package.json')), 'out');
  for (const f of EXTRA_WASM_FILES) copyFileSync(join(extraDir, f), join('dist/wasm', f));
  // Swift: dựng riêng, để trong repo (packages/core/grammars/README.md).
  copyFileSync('../core/grammars/tree-sitter-swift.wasm', 'dist/wasm/tree-sitter-swift.wasm');
  copyFileSync('../webview/src/style.css', 'dist/webview.css');
}
copyAssets();

if (watch) {
  for (const config of configs) {
    const ctx = await esbuild.context(config);
    await ctx.watch();
  }
  console.log('[esbuild] đang theo dõi thay đổi...');
} else {
  await Promise.all(configs.map((config) => esbuild.build(config)));
  console.log('[esbuild] build xong');
}
