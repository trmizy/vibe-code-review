// Dựng lại packages/core/grammars/tree-sitter-swift.wasm từ mã nguồn, để ai cũng kiểm tra được file WASM trong repo.
//
// Vì sao phải tự dựng: bản Swift dựng sẵn trong gói tree-sitter-wasms làm V8 hết bộ nhớ khi nạp, còn gói
// tree-sitter-swift trên npm chỉ có mã C. Scanner của nó dùng `1UL << n` và `1 << n` với n tới 40: trên WASM 32-bit
// `long` và `int` chỉ có 32 bit, nên phép dịch đó là hành vi không xác định. Bản vá đổi thành `1ULL << n`.
//
// Cần: Node 18+, mạng (tải tree-sitter-swift@0.7.1 và tree-sitter-cli@0.25.10 qua npm), và Docker hoặc emcc
// (tree-sitter tự dùng image emscripten khi không thấy emcc). Mất khoảng 7 phút.
// Chạy: node packages/core/scripts/build-swift-grammar.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GRAMMAR = 'tree-sitter-swift@0.7.1';
const CLI = 'tree-sitter-cli@0.25.10';
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'grammars', 'tree-sitter-swift.wasm');

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const work = mkdtempSync(join(tmpdir(), 'swift-grammar-'));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });

run(npm, ['pack', GRAMMAR, '--pack-destination', work], work);
run('tar', ['-xzf', 'tree-sitter-swift-0.7.1.tgz'], work);
const grammarDir = join(work, 'package');

const scannerPath = join(grammarDir, 'src', 'scanner.c');
let scanner = readFileSync(scannerPath, 'utf8');
const patches = [
  ['1UL << FAKE_TRY_BANG', '1ULL << FAKE_TRY_BANG'],
  ['(suppressing_symbols & 1 << suppressor)', '(suppressing_symbols & (1ULL << suppressor))'],
];
for (const [from, to] of patches) {
  if (!scanner.includes(from)) throw new Error(`Không thấy đoạn cần vá trong scanner.c: ${from}`);
  scanner = scanner.replace(from, to);
}
writeFileSync(scannerPath, scanner);

run(npx, ['--yes', CLI, 'build', '--wasm', '-o', out, grammarDir], work);
console.log(`ghi ${out}`);
