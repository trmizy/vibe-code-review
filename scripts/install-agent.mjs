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
  'Bản đồ code tĩnh cho repo TypeScript/JavaScript/Python: tìm nơi cài đặt một tính năng theo mô tả (tiếng Việt hoặc tiếng Anh), ' +
  'xem sửa một hàm/API/bảng DB thì ảnh hưởng API, code, test nào, lấy code kèm nơi gọi làm ngữ cảnh, và soát thay đổi chưa commit ' +
  '(hàm bị xoá còn bị gọi, test nên chạy). Use when locating where a feature is implemented, checking the blast radius before editing, ' +
  'or reviewing uncommitted changes in a TS/JS/Python codebase.';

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
  Có thể ghép nhiều lựa chọn trong một lần chạy.`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { claude: false, claudeProject: undefined, repo: undefined, agents: AGENTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--claude') opts.claude = true;
    else if (a === '--claude-project') opts.claudeProject = argv[++i];
    else if (a === '--repo') opts.repo = argv[++i];
    else if (a === '--agents') opts.agents = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else usage();
  }
  if (!opts.claude && !opts.claudeProject && !opts.repo) usage();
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

function installSkill(skillDir, cli) {
  copyCli(join(skillDir, 'bin'));
  write(join(skillDir, 'SKILL.md'), `---\nname: codemap\ndescription: ${JSON.stringify(DESCRIPTION)}\n---\n\n${render(cli)}`);
  console.log(`  chép CLI vào ${join(skillDir, 'bin')}`);
}

const opts = parseArgs(process.argv.slice(2));

console.log('Dựng CLI...');
execFileSync(process.execPath, [join(repoRoot, 'packages', 'core', 'scripts', 'build-cli.mjs'), '--minify'], { stdio: 'inherit' });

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
