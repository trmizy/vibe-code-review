// Dựng gói npm cho CLI vào out/npm (đã nằm trong .gitignore). Không tự đăng:
// người giữ tài khoản npm chạy `npm publish out/npm --access public` (hoặc workflow release làm khi có NPM_TOKEN).
// Phiên bản lấy theo packages/extension/package.json để extension, CLI và plugin Claude Code luôn cùng số.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NPM_NAME = '@trmizy/codemap';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'out', 'npm');
const dist = join(root, 'packages', 'core', 'dist');
const { version } = JSON.parse(readFileSync(join(root, 'packages', 'extension', 'package.json'), 'utf8'));

execFileSync(process.execPath, [join(root, 'packages', 'core', 'scripts', 'build-cli.mjs'), '--minify'], { stdio: 'inherit' });

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const cli = readFileSync(join(dist, 'codemap.cjs'), 'utf8');
writeFileSync(join(out, 'codemap.cjs'), cli.startsWith('#!') ? cli : `#!/usr/bin/env node\n${cli}`);
cpSync(join(dist, 'wasm'), join(out, 'wasm'), { recursive: true });
cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
cpSync(join(root, 'packages', 'extension', 'THIRD_PARTY_NOTICES.md'), join(out, 'THIRD_PARTY_NOTICES.md'));

const pkg = {
  name: NPM_NAME,
  version,
  description:
    'Static code map for AI coding agents: find where a feature lives, see the blast radius of a change, extract context, review uncommitted changes. 14 languages, runs offline.',
  license: 'AGPL-3.0-only',
  author: 'trmizy',
  homepage: 'https://github.com/trmizy/vibe-code-review#readme',
  repository: { type: 'git', url: 'git+https://github.com/trmizy/vibe-code-review.git' },
  bugs: { url: 'https://github.com/trmizy/vibe-code-review/issues' },
  bin: { codemap: 'codemap.cjs' },
  files: ['codemap.cjs', 'wasm/', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md'],
  engines: { node: '>=18' },
  keywords: ['code-map', 'call-graph', 'impact-analysis', 'tree-sitter', 'ai-agents', 'claude-code', 'cli'],
};
writeFileSync(join(out, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);

writeFileSync(
  join(out, 'README.md'),
  `# ${NPM_NAME}

Command-line version of [CodeMap](https://github.com/trmizy/vibe-code-review): a static map of a repository
(functions, classes, API routes, DB tables and the links between them) for AI coding agents and scripts.
It only reads files: it never runs the project's code and sends nothing over the network.

\`\`\`sh
npx -y ${NPM_NAME}@${version} search  . "change password" --json
npx -y ${NPM_NAME}@${version} impact  . "<id or keyword>" --json
npx -y ${NPM_NAME}@${version} extract . "<id or keyword>" --preset ai
npx -y ${NPM_NAME}@${version} changes . --json
npx -y ${NPM_NAME}@${version} inspect .
\`\`\`

Languages: TypeScript, JavaScript, Python, Go, Java, C#, PHP, Ruby, Rust, C, C++, Kotlin, Swift, Dart. Requires Node 18+.

Copyright (C) 2026 trmizy. Licensed under AGPL-3.0-only. Third-party components: see THIRD_PARTY_NOTICES.md.
`,
);

console.log(`Gói npm ở ${out} (${NPM_NAME}@${version}). Đăng bằng: npm publish ${out.replace(/\\/g, '/')} --access public`);
