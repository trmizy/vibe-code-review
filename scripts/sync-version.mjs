// Đồng bộ số phiên bản từ packages/extension/package.json sang plugin Claude Code
// (plugin.json, marketplace.json) và viết lại SKILL.md (gọi npx @trmizy/codemap@<phiên bản>).
// Gói npm tự lấy số này khi dựng (scripts/build-npm-cli.mjs). CI chạy lệnh này rồi `git diff --exit-code`
// để bắt trường hợp quên đồng bộ.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'));
const writeJson = (p, v) => writeFileSync(join(root, p), `${JSON.stringify(v, null, 2)}\n`);

const { version } = readJson('packages/extension/package.json');

const plugin = readJson('plugins/codemap/.claude-plugin/plugin.json');
plugin.version = version;
writeJson('plugins/codemap/.claude-plugin/plugin.json', plugin);

const market = readJson('.claude-plugin/marketplace.json');
for (const p of market.plugins) if (p.name === 'codemap') p.version = version;
writeJson('.claude-plugin/marketplace.json', market);

execFileSync(process.execPath, [join(root, 'scripts', 'install-agent.mjs'), '--plugin'], { stdio: 'inherit' });
console.log(`Phiên bản ${version}`);
