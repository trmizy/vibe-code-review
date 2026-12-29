import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { ConfigError, loadConfig, readSystem, UserError, type Config } from './config.js';
import { diffRuns, earliestFailing, failingSteps, formatDiff, formatSteps, quote, type RunDiff } from './diff.js';
import { acceptProposal, buildExpandPrompt, EXPAND_SYSTEM, expandNode, readProposal, writeProposal, type Proposal } from './expand.js';
import { buildExport, formatSplit, readManifest, splitSummary, writeExport, type ExportOptions } from './export.js';
import { hashPaths } from './fingerprint.js';
import { createProvider, type Provider } from './providers/index.js';
import { formatExchange, Recorder, recordingProvider } from './record.js';
import { renderReport } from './report.js';
import { BUILTIN_REPORT_URL, crashPayload, feedbackPayload, feedbackTarget, reportTarget, sendReport, VERSION } from './reporting.js';
import { planRun, runTree, selectCases, unseenSteps } from './run.js';
import { listRuns, readRun, resolveRun, saveRun } from './store.js';
import { coverage, loadTree } from './tree.js';
import { proposalTree, tryProposal } from './try.js';
import type { CaseTree } from './types.js';

const HELP = `casemap: run every case of an AI harness after a change, and see what broke.

Usage: casemap <command> [options]

Commands:
  validate                 Check the case files and show which leaves have no case yet
  run [--label <text>]     Run all cases and save the result (.casemap/runs/).
                           Exits with 1 if some case got no reply (ERROR)
      [--only <node id>]   Only this node and the nodes below it (repeatable)
      [--repeats <n>]      Attempts per case (overrides the config)
      [--dry-run]          Count the model calls it would make, and stop
  diff [<base> [<head>]]   Compare two runs (default: the two latest). Exits with 1 if a case broke
      [--no-gate]          Exit 0 even if a case broke
      [--ignore-noise]     Exit 1 only for broke cases unlikely to be chance (see "Broke or noise?")
      [--split <export>]   Also count by part of an export: trained on, held out, no data
  report [<run>]           Write an HTML map of a run (default: latest, compared with the one before)
      [--base <run>|--no-base] [--out <file>]
  runs                     List saved runs
  expand <node id>         Ask the expander model for other ways to say the node's cases and for
                           related situations the tree misses. Writes a proposal file to review
      [--cases <n>] [--leaves <n>] [--out <file>]
      [--try]              Then run the proposed cases on the target, as "try" does
      [--dry-run]          Print what would be sent to the expander, and stop
  try <proposal file>      Run the proposed cases on the target before you review them, and write
                           the results into the file ("tried:"). Cases that already fail show a gap
      [--kept] [--repeats <n>] [--dry-run]
  accept <proposal file>   Add the items marked "keep: true" to the tree (cases/added/)
  export [<run>]           Training data from a run's passing answers (default: latest run)
      [--out <dir>] [--format openai|trl] [--holdout <node id>]... [--holdout-share 0.2]
      [--per-case 1] [--max-per-leaf n] [--base <run>] [--include-fallback] [--no-system]
      [--step <name>]      Data for one agent of a multi-agent system: its input and output
  record                   Listen between your app and its model, and print each model call and
                           tool call (to check the "record:" setup in casemap.yaml). Ctrl+C stops
      [--upstream <url>] [--port <n>]
  feedback "<text>"        Send a note about casemap itself to its maintainers (or CASEMAP_REPORT_URL)
  version                  Print the casemap version

Options:
  --config <file>          Config file (default: casemap.yaml in the current folder)
  --no-report              Do not send a crash report for this command

Crash reports (opt-in): CASEMAP_REPORT=on sends them to casemap's maintainers; CASEMAP_REPORT_URL
(and CASEMAP_REPORT_TOKEN if it needs one) sends them to your own collector instead. A report holds the casemap version, command, platform and the error, with paths and keys removed;
never case text, prompts, replies or keys. CASEMAP_REPORT=off turns it off.

A run can be named by "last", "prev", its --label, its id (or the start of it), or its file path.
`;

interface Args {
  command: string | undefined;
  positional: string[];
  flags: Map<string, string[]>;
}

export function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string[]>();
  const positional: string[] = [];
  const bool = new Set(['--dry-run', '--try', '--kept', '--no-gate', '--ignore-noise', '--no-base', '--no-report', '--include-fallback', '--no-system', '--help', '-h']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(0, eq) : a;
      const value = eq > 0 ? a.slice(eq + 1) : bool.has(a) ? 'true' : argv[++i];
      if (value === undefined) throw new ConfigError(`${name} needs a value`);
      flags.set(name, [...(flags.get(name) ?? []), value]);
    } else positional.push(a);
  }
  return { command: positional.shift(), positional, flags };
}

const flag = (args: Args, name: string): string | undefined => args.flags.get(name)?.at(-1);

function findConfig(args: Args): Config {
  const given = flag(args, '--config');
  const path = given ?? ['casemap.yaml', 'casemap.yml'].find((f) => existsSync(f));
  if (!path) throw new ConfigError('No casemap.yaml in this folder. Create one (see the README) or pass --config <file>.');
  return loadConfig(path);
}

function rel(p: string): string {
  const r = relative(process.cwd(), p);
  return r && !r.startsWith('..') ? r.replace(/\\/g, '/') : p;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (!args.command || args.flags.has('--help') || args.flags.has('-h') || args.command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  switch (args.command) {
    case 'validate': return validate(findConfig(args));
    case 'run': return run(findConfig(args), args);
    case 'diff': return diff(findConfig(args), args);
    case 'report': return report(findConfig(args), args);
    case 'runs': return runs(findConfig(args));
    case 'expand': return expand(findConfig(args), args);
    case 'try': return tryCmd(findConfig(args), args);
    case 'accept': return accept(findConfig(args), args);
    case 'export': return exportRun(findConfig(args), args);
    case 'record': return record(findConfig(args), args);
    case 'feedback': return feedback(args);
    case 'version':
      process.stdout.write(`${VERSION}\n`);
      return 0;
    default:
      process.stderr.write(`Unknown command "${args.command}".\n\n${HELP}`);
      return 2;
  }
}

function validate(config: Config): number {
  const { tree, errors } = loadTree(config.cases);
  for (const e of errors) process.stderr.write(`error: ${e}\n`);
  const cov = coverage(tree, config.minCases);
  process.stdout.write(`${cov.nodes} nodes, ${cov.leaves} leaves, ${cov.cases} cases in ${rel(config.cases)}\n`);
  printCoverage(cov);
  return errors.length ? 1 : 0;
}

function printCoverage(cov: ReturnType<typeof coverage>): void {
  if (cov.empty.length) {
    process.stdout.write(`\nLeaves with no case (${cov.empty.length}): nobody tests these yet\n`);
    for (const id of cov.empty) process.stdout.write(`  ${id}\n`);
  }
  if (cov.thin.length) {
    process.stdout.write(`\nLeaves with few cases (${cov.thin.length}):\n`);
    for (const t of cov.thin) process.stdout.write(`  ${t.id} (${t.cases})\n`);
  }
}

async function run(config: Config, args: Args): Promise<number> {
  const { tree, errors } = loadTree(config.cases);
  if (errors.length) {
    for (const e of errors) process.stderr.write(`error: ${e}\n`);
    process.stderr.write('Fix the case files first (casemap validate).\n');
    return 1;
  }
  const only = args.flags.get('--only');
  const repeatsFlag = flag(args, '--repeats');
  const repeats = repeatsFlag ? Number(repeatsFlag) : config.repeats;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 50) throw new ConfigError('--repeats must be a whole number from 1 to 50');
  const selected = selectCases(tree, only);
  if (selected.length === 0) {
    process.stderr.write(only ? `No case under ${only.join(', ')}\n` : 'There are no cases yet.\n');
    return 1;
  }
  if (args.flags.has('--dry-run')) {
    const plan = planRun(tree, repeats, only);
    const total = plan.targetCalls + plan.judgeCalls;
    process.stdout.write(`Dry run: nothing is sent.\n`);
    process.stdout.write(`  ${plan.cases} cases x ${plan.repeats} attempts = ${plan.targetCalls} calls to the target (${config.target.provider}${config.target.model ? ` / ${config.target.model}` : ''})\n`);
    if (plan.judgeCalls) process.stdout.write(`  up to ${plan.judgeCalls} calls to the judge (${config.judge ? `${config.judge.provider}${config.judge.model ? ` / ${config.judge.model}` : ''}` : 'not configured!'})\n`);
    process.stdout.write(`  total: up to ${total} model calls\n`);
    if (plan.byRoot.length > 1) for (const r of plan.byRoot) process.stdout.write(`    ${r.id}: ${r.cases} cases, ${r.calls} calls\n`);
    if (config.target.provider === 'command') process.stdout.write('  Calls your harness makes inside each request (several agents, embeddings, retries) are not counted.\n');
    if (config.target.record) process.stdout.write(`  Recording is on: casemap would listen on ${config.target.record.host}:${config.target.record.port} and run the cases one at a time.\n`);
    return 0;
  }
  const label = flag(args, '--label');
  const opened = await openTarget(config);
  try {
    return await runWith(config, args, tree, selected, repeats, only, label, opened.target);
  } finally {
    await opened.close();
  }
}

async function runWith(config: Config, args: Args, tree: CaseTree, selected: CaseTree['cases'], repeats: number, only: string[] | undefined, label: string | undefined, target: Provider): Promise<number> {
  const judge = config.judge ? createProvider(config.judge, config.dir) : undefined;
  const system = readSystem(config, config.target);
  const fingerprint = config.target.fingerprint;
  const harness = fingerprint ? { hash: hashPaths(config.dir, fingerprint), paths: fingerprint } : undefined;
  process.stderr.write(`Running ${selected.length} cases x ${repeats} on ${target.name}${target.model ? ` / ${target.model}` : ''}\n`);
  const tty = process.stderr.isTTY;
  const result = await runTree(tree, {
    target, repeats, passThreshold: config.passThreshold, concurrency: config.concurrency,
    ...(judge ? { judge } : {}), ...(system !== undefined ? { system } : {}), ...(label ? { label } : {}), ...(only ? { only } : {}), ...(harness ? { harness } : {}),
    onProgress: (done, total) => {
      if (tty) process.stderr.write(`\r  ${done}/${total}`);
      else if (done === total) process.stderr.write(`  ${done}/${total}\n`);
    },
  });
  if (tty) process.stderr.write('\n');
  const previous = listRuns(config.runs).at(-1);
  const path = saveRun(config.runs, result);
  const pass = result.cases.filter((c) => c.status === 'pass').length;
  const errored = result.cases.filter((c) => c.status === 'error');
  const graded = result.cases.length - errored.length;
  process.stdout.write(`\n${pass}/${graded} cases pass${errored.length ? `, ${errored.length} could not run (ERROR)` : ''}. Saved ${rel(path)}\n`);
  const partial = result.cases.filter((c) => c.status !== 'error' && c.errors > 0).length;
  if (partial) process.stdout.write(`${partial} case(s) lost some attempts to errors; their pass rate uses the attempts that got a reply.\n`);
  const fallbacks = result.cases.filter((c) => c.attempts.some((a) => a.fallback)).length;
  if (fallbacks) process.stdout.write(`${fallbacks} case(s) were answered by a fallback model after a refusal; they are marked in the report.\n`);
  for (const c of result.cases.filter((x) => x.status === 'fail')) {
    const input = c.messages.at(-1)?.content ?? '';
    process.stdout.write(`  FAIL ${c.nodeId}  ${quote(input)}  ${c.passes}/${c.attempts.length - c.errors}\n`);
  }
  const failingCases = result.cases.filter((x) => x.status === 'fail');
  const failing = failingSteps(failingCases);
  if (failing.some((f) => f.step !== '')) {
    process.stdout.write(`  Where they fail (cases): ${formatSteps(failing)}\n`);
    process.stdout.write(`  Earliest failing step (look here first): ${formatSteps(earliestFailing(failingCases))}\n`);
  }
  if (errored.length) {
    const reasons = new Map<string, number>();
    for (const c of errored) for (const a of c.attempts) if (a.error) reasons.set(a.error.slice(0, 120), (reasons.get(a.error.slice(0, 120)) ?? 0) + 1);
    process.stdout.write(`\nERROR: ${errored.length} case(s) got no reply, so they say nothing about the system (not counted as pass or fail). Most common errors:\n`);
    for (const [msg, n] of [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)) process.stdout.write(`  ${n} x ${msg}\n`);
  }
  const unseen = unseenSteps(tree, result.cases);
  if (unseen.length) {
    process.stdout.write(`\nNever seen in any trace of this run: ${unseen.join(', ')}. Rules saying these did not run (notCalls, notCalledWith, maxCalls, excludes on the step) pass without evidence.\n`);
    process.stdout.write(`Check the names, or make the system report these steps${config.target.record ? ' (with record: post them to /__casemap/steps)' : ''}.\n`);
  }
  printCoverage(coverage(tree, config.minCases));
  if (previous) {
    const d = diffRuns(readRun(previous), result);
    const noisy = d.regressed.length - d.surelyRegressed.length;
    process.stdout.write(`\nSince ${d.base}: ${d.regressed.length} broke${noisy ? ` (${noisy} may be noise)` : ''}, ${d.fixed.length} fixed.${d.regressed.length ? ' Run "casemap diff" for details.' : ''}\n`);
  }
  process.stdout.write(`Map: casemap report\n`);
  // Exit 1 when cases could not run: a CI job must not look green because the system was unreachable.
  return errored.length ? 1 : 0;
}


function diff(config: Config, args: Args): number {
  const [a, b] = args.positional;
  const basePath = resolveRun(config.runs, a ?? 'prev');
  const headPath = resolveRun(config.runs, b ?? 'last');
  const d = diffRuns(readRun(basePath), readRun(headPath));
  printDiff(d);
  const split = flag(args, '--split');
  if (split) process.stdout.write(formatSplit(splitSummary(d.cases, readManifest(resolve(split))), readManifest(resolve(split))));
  if (args.flags.has('--no-gate')) return 0;
  // --ignore-noise: fail only for broke cases that are unlikely to be the model varying.
  const broke = args.flags.has('--ignore-noise') ? d.surelyRegressed : d.regressed;
  return broke.length ? 1 : 0;
}

function printDiff(d: RunDiff): void {
  process.stdout.write(formatDiff(d));
}

function report(config: Config, args: Args): number {
  const headPath = resolveRun(config.runs, args.positional[0] ?? 'last');
  const head = readRun(headPath);
  let base;
  if (!args.flags.has('--no-base')) {
    const baseRef = flag(args, '--base');
    if (baseRef) base = readRun(resolveRun(config.runs, baseRef));
    else {
      const all = listRuns(config.runs);
      const i = all.findIndex((p) => resolve(p) === resolve(headPath));
      if (i > 0) base = readRun(all[i - 1] as string);
    }
  }
  const out = resolve(flag(args, '--out') ?? resolve(config.runs, '..', 'report.html'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderReport(head, base), 'utf8');
  process.stdout.write(`Wrote ${rel(out)}${base ? ` (compared with ${base.id})` : ''}\n`);
  return 0;
}

function runs(config: Config): number {
  const all = listRuns(config.runs);
  if (!all.length) {
    process.stdout.write('No runs yet. Start with: casemap run\n');
    return 0;
  }
  for (const p of all) {
    const r = readRun(p);
    const pass = r.cases.filter((c) => c.status === 'pass').length;
    const err = r.cases.filter((c) => c.status === 'error').length;
    const graded = r.cases.length - err;
    process.stdout.write(`${r.id}${r.label ? `  [${r.label}]` : ''}  ${pass}/${graded} pass${err ? `  ${err} error` : ''}  ${r.target.provider}${r.target.model ? `/${r.target.model}` : ''}  prompt ${r.target.systemHash}${r.target.harnessHash ? `  harness ${r.target.harnessHash}` : ''}\n`);
  }
  return 0;
}

function count(args: Args, name: string, def: number, max: number): number {
  const v = flag(args, name);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new ConfigError(`${name} must be a whole number from 0 to ${max}`);
  return n;
}

/** True if `path` is `dir` or somewhere below it. */
function inside(dir: string, path: string): boolean {
  const r = relative(resolve(dir), resolve(path));
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

async function expand(config: Config, args: Args): Promise<number> {
  const nodeId = args.positional[0];
  if (!nodeId) throw new UserError('Usage: casemap expand <node id>   (see the ids with: casemap validate)');
  const { tree, errors } = loadTree(config.cases);
  if (errors.length) {
    for (const e of errors) process.stderr.write(`error: ${e}\n`);
    process.stderr.write('Fix the case files first (casemap validate).\n');
    return 1;
  }
  if (!tree.byId.has(nodeId)) throw new UserError(`No node "${nodeId}". Node ids look like ${[...tree.byId.keys()].slice(0, 3).join(', ')}`);
  const conf = config.expander ?? config.judge;
  if (!conf) throw new ConfigError('Add an "expander:" model to casemap.yaml (same keys as "target"), or a "judge:" to reuse it.');
  const want = { cases: count(args, '--cases', 8, 30), leaves: count(args, '--leaves', 4, 12) };
  if (want.cases + want.leaves === 0) throw new ConfigError('Nothing to ask for: --cases and --leaves are both 0');
  const out = flag(args, '--out');
  if (out && inside(config.cases, resolve(out))) throw new ConfigError('Write the proposal outside the cases folder: it is not part of the tree until you accept it.');
  if (args.flags.has('--dry-run')) {
    // Shows exactly what would go to the expander, so it can be checked for private data first.
    const prompt = buildExpandPrompt(tree, nodeId, want);
    process.stdout.write(`Dry run: nothing is sent. 1 call to the expander (${conf.provider}${conf.model ? ` / ${conf.model}` : ''}), ${prompt.length + EXPAND_SYSTEM.length} characters:\n\n`);
    process.stdout.write(`--- system ---\n${EXPAND_SYSTEM}\n--- user ---\n${prompt}\n`);
    if (args.flags.has('--try')) process.stdout.write('\n--try would then run the proposed cases; count those with: casemap try <file> --dry-run\n');
    return 0;
  }
  const provider = createProvider(conf, config.dir);
  process.stderr.write(`Asking ${provider.name}${provider.model ? ` / ${provider.model}` : ''} for ${want.cases} case(s) and ${want.leaves} situation(s) around ${nodeId}...\n`);
  const { proposal, dropped } = await expandNode(tree, nodeId, provider, want);
  let path: string;
  if (out) {
    path = resolve(out);
    if (existsSync(path)) throw new UserError(`${rel(path)} already exists`);
    writeProposal(dirname(path), proposal, path);
  } else {
    if (inside(config.cases, config.proposals)) throw new ConfigError('"proposals" must be outside the cases folder.');
    path = writeProposal(config.proposals, proposal);
  }
  process.stdout.write(`${proposal.cases.length} new way(s) to say it, ${proposal.leaves.length} related situation(s). Wrote ${rel(path)}\n`);
  if (dropped.length) {
    process.stdout.write(`Left out or changed (${dropped.length}):\n`);
    for (const d of dropped.slice(0, 30)) process.stdout.write(`  - ${d}\n`);
    if (dropped.length > 30) process.stdout.write(`  - ... and ${dropped.length - 30} more\n`);
    if (proposal.leaves.some((l) => l.rejected?.length)) process.stdout.write('Criteria casemap could not read are kept under "rejected" in the file, to fix or delete.\n');
  }
  if (args.flags.has('--try')) {
    process.stdout.write('\n');
    await tryFile(config, tree, path, proposal, args);
    return 0;
  }
  process.stdout.write(`Before you review, see how the system does on them: casemap try ${rel(path)}\n`);
  process.stdout.write(`Review it: set "keep: true" on what you want (edit freely), then: casemap accept ${rel(path)}\n`);
  return 0;
}

async function tryCmd(config: Config, args: Args): Promise<number> {
  const file = args.positional[0];
  if (!file) throw new UserError('Usage: casemap try <proposal file>');
  const { tree, errors } = loadTree(config.cases);
  if (errors.length) {
    for (const e of errors) process.stderr.write(`error: ${e}\n`);
    process.stderr.write('Fix the case files first (casemap validate).\n');
    return 1;
  }
  const path = resolve(file);
  return tryFile(config, tree, path, readProposal(path), args);
}

async function tryFile(config: Config, tree: CaseTree, path: string, proposal: Proposal, args: Args): Promise<number> {
  const repeatsFlag = flag(args, '--repeats');
  const repeats = repeatsFlag ? Number(repeatsFlag) : config.repeats;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 50) throw new ConfigError('--repeats must be a whole number from 1 to 50');
  const kept = args.flags.has('--kept');
  if (args.flags.has('--dry-run')) {
    const built = proposalTree(tree, proposal, kept);
    if (built.refs.length === 0) throw new UserError(kept ? 'Nothing is marked "keep: true" in the proposal' : 'The proposal has no case to try');
    const plan = planRun(built.tree, repeats);
    process.stdout.write(`Dry run: nothing is sent.\n  ${plan.cases} proposed cases x ${repeats} attempts = ${plan.targetCalls} calls to the target`);
    process.stdout.write(`${plan.judgeCalls ? `, up to ${plan.judgeCalls} calls to the judge` : ''}\n`);
    return 0;
  }
  const opened = await openTarget(config);
  try {
    return await tryWith(config, path, tree, proposal, repeats, kept, opened.target);
  } finally {
    await opened.close();
  }
}

async function tryWith(config: Config, path: string, tree: CaseTree, proposal: Proposal, repeats: number, kept: boolean, target: Provider): Promise<number> {
  const judge = config.judge ? createProvider(config.judge, config.dir) : undefined;
  const system = readSystem(config, config.target);
  process.stderr.write(`Trying the proposed cases x ${repeats} on ${target.name}${target.model ? ` / ${target.model}` : ''}\n`);
  const tty = process.stderr.isTTY;
  const summary = await tryProposal(tree, proposal, {
    target, repeats, passThreshold: config.passThreshold, concurrency: config.concurrency,
    ...(judge ? { judge } : {}), ...(system !== undefined ? { system } : {}),
    onProgress: (done, total) => {
      if (tty) process.stderr.write(`\r  ${done}/${total}`);
      else if (done === total) process.stderr.write(`  ${done}/${total}\n`);
    },
  }, kept);
  if (tty) process.stderr.write('\n');
  writeProposal(dirname(path), proposal, path);
  process.stdout.write(`${summary.fail} of ${summary.tried} proposed cases already fail, ${summary.pass} pass${summary.error ? `, ${summary.error} got no reply` : ''}. Results are in ${rel(path)} under "tried:".\n`);
  if (summary.failing.length) {
    process.stdout.write('Already failing (they show a gap; usually worth keeping):\n');
    for (const f of summary.failing) {
      process.stdout.write(`  ${f.where}  ${quote(f.input)}  ${f.result.passes}/${f.result.attempts}${f.result.failed ? `  missed: ${f.result.failed.join('; ')}` : ''}\n`);
    }
    if (summary.failing.some((f) => f.where !== 'new way to say it')) {
      process.stdout.write('New situations are checked against draft criteria: a fail there can be the draft\'s fault. Read the reply in the file.\n');
    }
  }
  process.stdout.write(`Review it: set "keep: true" on what you want (edit freely), then: casemap accept ${rel(path)}\n`);
  return 0;
}

function accept(config: Config, args: Args): number {
  const file = args.positional[0];
  if (!file) throw new UserError('Usage: casemap accept <proposal file>');
  const res = acceptProposal(resolve(file), config.cases);
  process.stdout.write(`Added ${res.cases} case(s) and ${res.leaves} situation(s) in ${rel(res.file)}\n`);
  if (res.skipped) process.stdout.write(`${res.skipped} kept case(s) were already in the tree.\n`);
  for (const r of res.renamed) process.stdout.write(`Renamed a situation whose id was taken: ${r}\n`);
  if (res.leaves) process.stdout.write('The criteria of new situations are drafts: have someone who knows the domain check them.\n');
  process.stdout.write('Next: casemap run, to see how the system does on them.\n');
  return 0;
}

function exportRun(config: Config, args: Args): number {
  const run = readRun(resolveRun(config.runs, args.positional[0] ?? 'last'));
  const format = flag(args, '--format') ?? 'openai';
  if (format !== 'openai' && format !== 'trl') throw new ConfigError('--format must be openai or trl');
  const opts: ExportOptions = {
    perCase: count(args, '--per-case', 1, 20) || 1,
    maxPerLeaf: count(args, '--max-per-leaf', 0, 100000),
    includeFallback: args.flags.has('--include-fallback'),
    system: !args.flags.has('--no-system'),
  };
  const holdout = args.flags.get('--holdout');
  if (holdout) opts.holdout = holdout;
  const share = flag(args, '--holdout-share');
  if (share !== undefined) {
    const n = Number(share);
    if (!Number.isFinite(n) || n < 0 || n > 0.9) throw new ConfigError('--holdout-share must be a number from 0 to 0.9');
    opts.holdoutShare = n;
  }
  const base = flag(args, '--base');
  if (base) opts.base = readRun(resolveRun(config.runs, base));
  const step = flag(args, '--step');
  if (step) opts.step = step;
  const result = buildExport(run, opts);
  const out = resolve(flag(args, '--out') ?? resolve(config.runs, '..', 'export', run.id));
  writeExport(out, result, format);
  const m = result.manifest;
  const leaves = Object.entries(m.leaves);
  const bySplit = (s: string): string[] => leaves.filter(([, l]) => l.split === s).map(([id]) => id);
  process.stdout.write(`Exported run ${run.id}${run.label ? ` [${run.label}]` : ''} to ${rel(out)}\n`);
  process.stdout.write(`  train.jsonl       ${m.counts.train} samples from ${bySplit('train').length} leaves\n`);
  process.stdout.write(`  heldout.jsonl     ${m.counts.heldout} samples from ${bySplit('heldout').length} held-out leaves (do NOT train on these)\n`);
  process.stdout.write(`  preference.jsonl  ${m.counts.preference} pairs (passing vs failing answer to the same case)\n`);
  const sk = m.counts.skipped;
  const skipped = Object.entries(sk).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
  if (skipped.length) process.stdout.write(`  Left out: ${skipped.join(', ')}\n`);
  for (const [split, text] of [['heldout', 'Held out'], ['nodata', 'No passing answer yet (nothing to learn from; still measured)']] as const) {
    const ids = bySplit(split);
    if (ids.length) process.stdout.write(`${text}: ${ids.join(', ')}\n`);
  }
  if (m.step) process.stdout.write(`Samples are the input and output of step "${m.step}" where every rule on that step passed.${m.counts.train + m.counts.heldout === 0 ? ' None found: add rules with "step: ' + m.step + '" and make the trace include each step\'s "input".' : ''}\n`);
  else if (!m.systemIncluded) process.stdout.write('The run has no system prompt (your harness builds it), so samples hold only the conversation.\n');
  if (m.counts.keywordOnly) process.stdout.write(`${m.counts.keywordOnly} sample(s) were checked only by keywords or patterns, not by a judge: read them before training.\n`);
  if (run.target.provider === 'command' && !m.step) process.stdout.write('The answers came from your whole harness (retrieval, tools); a model trained on them sees only the conversation.\n');
  process.stdout.write(`\nAfter training, point "target" at the trained model and run:\n  casemap run --label trained\n  casemap diff ${run.label ?? run.id} trained --split ${rel(out)}\n`);
  return 0;
}

/**
 * The target, with the recorder in front of it when "record:" is set. close() stops the recorder
 * and says when no model call reached it (the app is most likely still pointed at the model).
 */
async function openTarget(config: Config): Promise<{ target: Provider; close(): Promise<void> }> {
  const rc = config.target.record;
  if (!rc) return { target: createProvider(config.target, config.dir), close: () => Promise.resolve() };
  const recorder = new Recorder(rc);
  const url = await recorder.start();
  process.stderr.write(`Recording model calls on ${url}, passed on to ${rc.upstream}. Cases run one at a time.\n`);
  const target = recordingProvider(createProvider(config.target, config.dir, { CASEMAP_RECORD_URL: url }), recorder);
  return {
    target,
    async close() {
      await recorder.stop();
      if (recorder.cases > 0 && recorder.casesWithCalls === 0) {
        process.stdout.write(`No model call reached ${url} during the run. Point your app's model address at it (only host and port change; CASEMAP_RECORD_URL holds it for your command), then run again.\n`);
      } else if (recorder.casesWithCalls < recorder.cases) {
        process.stdout.write(`${recorder.cases - recorder.casesWithCalls} of ${recorder.cases} attempts made no model call (the app answered on its own, or failed first).\n`);
      }
      if (recorder.stray) process.stdout.write(`${recorder.stray} model call(s) or posted step(s) came between cases and are in no trace (does your app call the model after it replies? see settleMs).\n`);
      else if (recorder.cases > 0) process.stdout.write('0 stray: no model call or posted step came between cases.\n');
    },
  };
}

async function record(config: Config, args: Args): Promise<number> {
  const upstream = flag(args, '--upstream') ?? config.target.record?.upstream;
  if (!upstream) throw new ConfigError('Add "record: { upstream: <model server address> }" under "target" in casemap.yaml, or pass --upstream.');
  const portFlag = flag(args, '--port');
  const port = portFlag ? Number(portFlag) : config.target.record?.port ?? 8790;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError('--port must be a whole number from 1 to 65535');
  let base: URL;
  try {
    base = new URL(upstream);
  } catch {
    throw new ConfigError(`--upstream is not an address: ${upstream}`);
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new ConfigError('--upstream must start with http:// or https://');
  const recorder = new Recorder({ upstream: base.toString().replace(/\/+$/, ''), port, host: config.target.record?.host ?? '127.0.0.1', settleMs: 0 });
  const url = await recorder.start();
  recorder.onExchange = (x) => process.stdout.write(`${formatExchange(x)}\n`);
  recorder.onSteps = (steps) => {
    for (const s of steps) process.stdout.write(`step from the app  ${String(s['name'] ?? s['tool'] ?? s['agent'] ?? '?')}${s['input'] !== undefined ? `(${JSON.stringify(s['input']).slice(0, 80)})` : ''}\n`);
  };
  process.stdout.write(`Listening on ${url}, passing calls on to ${base.toString().replace(/\/+$/, '')}.\nPoint your app's model address at ${url} (only host and port change), use the app, and watch the calls here.\nSteps the app runs itself can be posted to ${url}/__casemap/steps. Ctrl+C stops.\n`);
  await new Promise<void>((r) => process.once('SIGINT', () => r()));
  await recorder.stop();
  return 0;
}

async function feedback(args: Args): Promise<number> {
  const message = args.positional.join(' ').trim();
  if (!message) throw new UserError('Usage: casemap feedback "what went wrong or what you need"');
  const target = feedbackTarget();
  if (!target) {
    throw new UserError(process.env['CASEMAP_REPORT']?.trim().toLowerCase() === 'off'
      ? 'CASEMAP_REPORT=off: nothing is sent. Open an issue at https://github.com/trmizy/vibe-code-review/issues instead.'
      : 'This copy has no collector built in. Set CASEMAP_REPORT_URL to yours (https, or http://localhost), or open an issue at https://github.com/trmizy/vibe-code-review/issues.');
  }
  const res = await sendReport(target, feedbackPayload(message));
  if (!res.ok) {
    process.stderr.write(`Could not send feedback to ${new URL(target.url).host}: ${res.error}\n`);
    return 1;
  }
  process.stdout.write(`Sent feedback ${res.id} to ${new URL(target.url).host}.\n`);
  return 0;
}

/** True for what looks like a bug in casemap, not a user mistake or a missing file or network. */
function isBug(e: unknown): boolean {
  if (e instanceof UserError) return false;
  const code = (e as { code?: unknown; syscall?: unknown } | null)?.code;
  return !(typeof code === 'string' && (e as { syscall?: unknown }).syscall !== undefined);
}

async function onCrash(e: unknown, argv: string[]): Promise<void> {
  process.stderr.write(`casemap: ${e instanceof Error ? e.message : String(e)}\n`);
  if (!isBug(e)) return;
  const target = argv.includes('--no-report') ? undefined : reportTarget();
  if (!target) {
    process.stderr.write(BUILTIN_REPORT_URL && !argv.includes('--no-report') && process.env['CASEMAP_REPORT']?.trim().toLowerCase() !== 'off'
      ? 'This looks like a bug in casemap. To send crash reports to its maintainers, set CASEMAP_REPORT=on (they hold the version, command, platform and the error with paths and keys removed; never your cases, prompts or replies). Or report it at https://github.com/trmizy/vibe-code-review/issues\n'
      : 'This looks like a bug in casemap. Please report it at https://github.com/trmizy/vibe-code-review/issues (set CASEMAP_REPORT_URL to send crash reports to your own collector).\n');
    return;
  }
  const command = argv.find((a) => !a.startsWith('-')) ?? 'help';
  const res = await sendReport(target, crashPayload(e, command));
  const host = new URL(target.url).host;
  process.stderr.write(res.ok
    ? `Sent crash report ${res.id} to ${host} (version, command, platform and the error with paths and keys removed).\n`
    : `Could not send the crash report to ${host}: ${res.error}\n`);
}

const argv = process.argv.slice(2);
main(argv).then(
  (code) => process.exit(code),
  async (e: unknown) => {
    await onCrash(e, argv);
    process.exit(e instanceof UserError ? 2 : 1);
  },
);
