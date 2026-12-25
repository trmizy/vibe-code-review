// Bundle CLI thành một file Node + chép WASM cần thiết bên cạnh, để chạy được mà không cần node_modules.
// --minify: dùng cho bản chép vào repo của người dùng (skill/agent), để chính CodeMap bỏ qua nó khi quét.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..');
const out = join(pkg, 'dist');
const require = createRequire(import.meta.url);
const wasmSrc = dirname(require.resolve('@vscode/tree-sitter-wasm'));
// Kotlin, Dart: không có trong @vscode/tree-sitter-wasm.
const extraSrc = join(dirname(require.resolve('tree-sitter-wasms/package.json')), 'out');

await esbuild.build({
  entryPoints: [join(pkg, 'src/cli.ts')],
  outfile: join(out, 'codemap.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  logLevel: 'warning',
  minify: process.argv.includes('--minify'),
  define: { 'import.meta.url': 'undefined' },
});

mkdirSync(join(out, 'wasm'), { recursive: true });
for (const f of ['tree-sitter.wasm', 'tree-sitter-typescript.wasm', 'tree-sitter-tsx.wasm', 'tree-sitter-javascript.wasm', 'tree-sitter-python.wasm', 'tree-sitter-go.wasm', 'tree-sitter-java.wasm', 'tree-sitter-c-sharp.wasm', 'tree-sitter-php.wasm', 'tree-sitter-ruby.wasm', 'tree-sitter-rust.wasm', 'tree-sitter-cpp.wasm']) {
  copyFileSync(join(wasmSrc, f), join(out, 'wasm', f));
}
for (const f of ['tree-sitter-kotlin.wasm', 'tree-sitter-dart.wasm']) copyFileSync(join(extraSrc, f), join(out, 'wasm', f));
// Swift: dựng riêng, để trong repo (xem grammars/README.md).
copyFileSync(join(pkg, 'grammars', 'tree-sitter-swift.wasm'), join(out, 'wasm', 'tree-sitter-swift.wasm'));
