// Cài CodeMap cho các AI coding agent: dựng CLI một file + WASM, chép vào chỗ agent đọc được,
// và viết hướng dẫn (agents/codemap.md) theo định dạng của từng agent.
// Không dùng thư viện ngoài. Chỉ ghi vào đúng các đường dẫn được in ra.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const coreDist = join(repoRoot, 'packages', 'core', 'dist');
const template = readFileSync(join(repoRoot, 'agents', 'codemap.md'), 'utf8').replace(/\r\n/g, '\n');

const START = '<!-- codemap:start -->';
const END = '<!-- codemap:end -->';
const AGENTS = ['codex', 'cursor', 'copilot', 'gemini'];

const DESCRIPTION =
  'Static code map of the repository (TypeScript, JavaScript, Python, Go, Java, C#, PHP, Ruby, Rust, C, C++, Kotlin, Swift, Dart): ' +
  'find where a feature is implemented from a description (English or Vietnamese), see which API routes, code and tests ' +
  'depend on a function, route or DB table before editing it, extract a function with its callers as context, and review ' +
  'uncommitted changes (deleted functions still called, tests to run). Use when locating a feature, checking the blast radius ' +
  'before an edit, or reviewing changes before finishing.';

const PLUGIN_SKILL = join(repoRoot, 'plugins', 'codemap', 'skills', 'codemap', 'SKILL.md');
const NPM_NAME = '@trmizy/codemap';

function usage() {
  console.log(`Cách dùng:
  node scripts/install-agent.mjs --claude
      Skill cho Claude Code ở mức người dùng: ~/.claude/skills/codemap
  node scripts/install-agent.mjs --claude-project <repo>
      Skill cho Claude Code trong một project: <repo>/.claude/skills/codemap
  node scripts/install-agent.mjs --repo <repo> [--agents ${AGENTS.join(',')}]
      Chép CLI vào <repo>/.codemap/bin và viết hướng dẫn cho agent khác:
        codex   -> <repo>/AGENTS.md (chèn/thay khối giữa ${START} và ${END})
        cursor  -> <repo>/.cursor/rules/codemap.mdc
        copilot -> <repo>/.github/copilot-instructions.md (khối như trên)
        gemini  -> <repo>/GEMINI.md (khối như trên)
  node scripts/install-agent.mjs --plugin
      Viết lại skill của plugin Claude Code (plugins/codemap/skills/codemap/SKILL.md),
      gọi CLI qua npx ${NPM_NAME}@<phiên bản extension>. Chạy mỗi khi sửa agents/codemap.md hay đổi phiên bản.
  Có thể ghép nhiều lựa chọn trong một lần chạy.`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { claude: false, claudeProject: undefined, repo: undefined, agents: AGENTS, plugin: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--claude') opts.claude = true;
    else if (a === '--plugin') opts.plugin = true;
    else if (a === '--claude-project') opts.claudeProject = argv[++i];
    else if (a === '--repo') opts.repo = argv[++i];
    else if (a === '--agents') opts.agents = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else usage();
  }
  if (!opts.claude && !opts.claudeProject && !opts.repo && !opts.plugin) usage();
  if (opts.claudeProject === '' || opts.repo === '' || opts.agents.some((a) => !AGENTS.includes(a))) usage();
  for (const dir of [opts.claudeProject, opts.repo]) {
    if (dir !== undefined && !existsSync(dir)) {
      console.error(`Không thấy thư mục ${dir}`);
      process.exit(1);
    }
  }
  return opts;
}

/** Đường dẫn dùng trong lệnh: dấu / cho mọi hệ điều hành, có ngoặc kép nếu chứa khoảng trắng. */
function cliCommand(path) {
  const p = path.replace(/\\/g, '/');
  return /\s/.test(p) ? `node "${p}"` : `node ${p}`;
}

function render(cli) {
  return template.replaceAll('{{CLI}}', cli);
}

/** Hạ mọi heading một bậc để nhét vào file hướng dẫn có sẵn của người dùng. */
function demote(markdown) {
  let inFence = false;
  return markdown
    .split('\n')
    .map((line) => {
      if (/^(```|~~~)/.test(line)) inFence = !inFence;
      return !inFence && /^#{1,5} /.test(line) ? `#${line}` : line;
    })
    .join('\n');
}

function copyCli(binDir) {
  rmSync(binDir, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true });
  cpSync(join(coreDist, 'codemap.cjs'), join(binDir, 'codemap.cjs'));
  cpSync(join(coreDist, 'wasm'), join(binDir, 'wasm'), { recursive: true });
}

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
  console.log(`  ghi ${path}`);
}

/** Chèn khối CodeMap vào file của người dùng, hoặc thay khối cũ nếu đã có. Phần còn lại giữ nguyên. */
function upsertBlock(path, body) {
  const block = `${START}\n${body.trimEnd()}\n${END}`;
  const old = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const s = old.indexOf(START);
  const e = old.indexOf(END);
  let next;
  if (s >= 0 && e > s) next = old.slice(0, s) + block + old.slice(e + END.length);
  else next = old.trim() ? `${old.trimEnd()}\n\n${block}\n` : `${block}\n`;
  write(path, next);
}

function skillFile(cli) {
  return `---\nname: codemap\ndescription: ${JSON.stringify(DESCRIPTION)}\n---\n\n${render(cli)}`;
}

function installSkill(skillDir, cli) {
  copyCli(join(skillDir, 'bin'));
  write(join(skillDir, 'SKILL.md'), skillFile(cli));
  console.log(`  chép CLI vào ${join(skillDir, 'bin')}`);
}

const opts = parseArgs(process.argv.slice(2));

if (opts.plugin) {
  // Plugin không mang theo CLI (24 MB WASM): skill gọi gói npm đúng phiên bản.
  const { version } = JSON.parse(readFileSync(join(repoRoot, 'packages', 'extension', 'package.json'), 'utf8'));
  console.log('Plugin Claude Code:');
  write(PLUGIN_SKILL, skillFile(`npx -y ${NPM_NAME}@${version}`));
}

if (opts.claude || opts.claudeProject || opts.repo) {
  console.log('Dựng CLI...');
  execFileSync(process.execPath, [join(repoRoot, 'packages', 'core', 'scripts', 'build-cli.mjs'), '--minify'], { stdio: 'inherit' });
}

if (opts.claude) {
  const dir = join(homedir(), '.claude', 'skills', 'codemap');
  console.log('Claude Code (người dùng):');
  installSkill(dir, cliCommand(join(dir, 'bin', 'codemap.cjs')));
}

if (opts.claudeProject) {
  const repo = resolve(opts.claudeProject);
  const dir = join(repo, '.claude', 'skills', 'codemap');
  console.log(`Claude Code (project ${repo}):`);
  installSkill(dir, cliCommand(relative(repo, join(dir, 'bin', 'codemap.cjs'))));
}

if (opts.repo) {
  const repo = resolve(opts.repo);
  const bin = join(repo, '.codemap', 'bin');
  console.log(`Agent khác (project ${repo}):`);
  copyCli(bin);
  // Tự bỏ qua chính nó trong git, không đụng .gitignore của người dùng.
  write(join(repo, '.codemap', '.gitignore'), '*');
  console.log(`  chép CLI vào ${bin}`);
  const body = render(cliCommand('.codemap/bin/codemap.cjs'));
  for (const agent of opts.agents) {
    if (agent === 'codex') upsertBlock(join(repo, 'AGENTS.md'), demote(body));
    if (agent === 'copilot') upsertBlock(join(repo, '.github', 'copilot-instructions.md'), demote(body));
    if (agent === 'gemini') upsertBlock(join(repo, 'GEMINI.md'), demote(body));
    if (agent === 'cursor') {
      write(join(repo, '.cursor', 'rules', 'codemap.mdc'), `---\ndescription: ${JSON.stringify(DESCRIPTION)}\nalwaysApply: false\n---\n\n${body}`);
    }
  }
}

console.log('Xong.');
