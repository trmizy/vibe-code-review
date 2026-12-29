import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { dump, load } from 'js-yaml';
import { UserError } from './config.js';
import { criterionLabel, stepNamesOf } from './criteria.js';
import { normalize } from './normalize.js';
import type { Provider } from './providers/index.js';
import { loadTree, parseRubric } from './tree.js';
import type { TriedResult } from './try.js';
import type { CaseNode, CaseTree, Criterion } from './types.js';

/**
 * `casemap expand <node>`: a model proposes (1) other ways users say the same thing and
 * (2) related situations the tree does not cover yet, each changing one dimension.
 * Nothing goes into the tree until a person marks it `keep: true` and runs `casemap accept`.
 */

export interface ProposedCase {
  keep: boolean;
  input: string;
  why?: string;
  /** Full id of a situation under the target that the case belongs to; absent: the target itself. */
  situation?: string;
  /** Written by `casemap try`. */
  tried?: TriedResult;
}

export interface ProposedLeaf {
  keep: boolean;
  /** Full id of the node the new leaf goes under. */
  parent: string;
  id: string;
  title: string;
  dims: Record<string, string>;
  /** Which dimension changed, from what to what. */
  changes: string;
  /** How a good answer differs from the target's. */
  expected: string;
  /** Draft criteria in case-file form, e.g. {includes: [...]}. */
  rubric: Record<string, unknown>[];
  /** Draft criteria casemap could not read, with the reason: fix one and move it into "rubric", or delete it. */
  rejected?: { criterion: unknown; error: string }[];
  cases: string[];
  /** Written by `casemap try`: one result per case, in the same order. */
  tried?: (TriedResult | null)[];
}

export interface Proposal {
  format: 'casemap-proposal';
  version: 1;
  target: string;
  createdAt: string;
  generatedBy: string;
  cases: ProposedCase[];
  leaves: ProposedLeaf[];
  /** When `casemap try` last ran the proposal, on which target, with how many attempts per case. */
  tried?: { at: string; model: string; repeats: number };
}

export interface ExpandCounts {
  cases: number;
  leaves: number;
}

const ID_RE = /^[\p{L}\p{N}_.-]+$/u;

export const EXPAND_SYSTEM =
  'You help build a tree of test cases for an AI assistant. Each leaf of the tree is one situation; ' +
  'its cases are different ways real users describe that situation, and its criteria say what any good answer must do. ' +
  'You propose new cases and new related situations so that a fix for one case does not leave similar cases broken. ' +
  'Reply with one JSON object only, no other text.';

/** The request sent to the model, built from the node's place in the tree. */
export function buildExpandPrompt(tree: CaseTree, nodeId: string, want: ExpandCounts): string {
  const node = tree.byId.get(nodeId);
  if (!node) throw new UserError(`No node "${nodeId}" in the case tree`);
  const chain: CaseNode[] = [];
  for (let n: CaseNode | undefined = node; n; n = n.parentId ? tree.byId.get(n.parentId) : undefined) chain.unshift(n);
  const parent = node.parentId ? tree.byId.get(node.parentId) : undefined;
  const dimsText = (d: Record<string, string>): string => Object.entries(d).map(([k, v]) => `${k}=${v}`).join(', ') || 'none';
  // The node's own criteria and those it inherits from its parents; never those of its children.
  const rubric = chain.flatMap((n) => n.rubric);
  const existing = tree.cases.filter((c) => c.nodeId === node.id || c.nodeId.startsWith(`${node.id}/`)).slice(0, 40);
  const below = [...tree.byId.values()].filter((n) => n.id.startsWith(`${node.id}/`));
  const siblings = (parent?.children ?? tree.roots).filter((s) => s.id !== node.id);
  // Dimensions from the target's own top-level tree only (other trees describe other topics).
  const rootId = chain[0]?.id ?? node.id;
  const vocabulary = new Map<string, Set<string>>();
  for (const n of tree.byId.values()) {
    if (n.id !== rootId && !n.id.startsWith(`${rootId}/`)) continue;
    for (const [k, v] of Object.entries(n.dims)) (vocabulary.get(k) ?? vocabulary.set(k, new Set()).get(k))?.add(v);
  }
  // Step and tool names the tree's trace rules already use, so drafts can check steps too.
  const { names: stepNames, words: stepWords, example, order } = stepVocabulary(tree, rootId);
  const language = languageOf(existing.map((c) => c.messages[c.messages.length - 1]?.content ?? ''));

  const lines: string[] = [];
  lines.push('TARGET SITUATION');
  lines.push(`Path: ${chain.map((n) => `${n.title} [${dimsText(n.dims)}]`).join(' > ')}`);
  lines.push(`Full id: ${node.id}`);
  lines.push('', 'Criteria a good answer must meet here (inherited ones included):');
  for (const c of rubric) lines.push(`- ${describe(c)}`);
  if (rubric.length === 0) lines.push('- (none written yet)');
  lines.push('', 'Cases already in the tree (do not repeat these):');
  for (const c of existing) {
    const where = c.nodeId === node.id ? '' : `  (in ${c.nodeId})`;
    lines.push(`- ${c.messages[c.messages.length - 1]?.content ?? ''}${where}`);
  }
  if (existing.length === 0) lines.push('- (none yet)');
  if (below.length) {
    lines.push('', 'More specific situations under the target, each with its own criteria on top of the above:');
    for (const b of below) {
      const own = b.rubric.map(describe).join('; ');
      lines.push(`- ${b.id}: ${b.title} [${dimsText(b.dims)}]${own ? `: ${own}` : ''}`);
    }
  }
  lines.push('', `Other situations next to it (under ${parent ? parent.title : 'the root'}):`);
  for (const s of siblings) lines.push(`- ${s.title} [${dimsText(s.dims)}]`);
  if (siblings.length === 0) lines.push('- (none)');
  if (vocabulary.size) {
    lines.push('', 'Dimensions used in the tree:');
    for (const [k, vs] of vocabulary) lines.push(`- ${k}: ${[...vs].join(', ')}`);
  }
  lines.push('', 'TASK');
  lines.push(`1. "cases": ${want.cases} new ways a real user might describe the TARGET situation, with the same meaning, so the same criteria apply.`);
  if (want.cases > 0) {
    lines.push(`   Write each one in its own style, and put the style in "why". Do what the style says, do not describe it${language ? `; every case in ${language}, also the one without diacritics; "mixed languages" means ${language} with a few English words` : ''}:`);
    for (let i = 0; i < want.cases; i++) lines.push(`   case ${i + 1}: ${CASE_STYLES[i % CASE_STYLES.length]}`);
  }
  if (below.length) {
    lines.push('   Spread them over the target and the more specific situations under it. When a case fits one of those, set "situation" to its id');
    lines.push('   so its criteria apply too; leave "situation" out for a case that fits the target as a whole.');
    lines.push('   A case placed in a situation must not contradict the values its criteria check (amounts, goals, days). It states those the user');
    lines.push('   has to say; values a note says come from elsewhere (a profile, earlier messages) may be left out.');
  }
  lines.push(`2. "leaves": ${want.leaves} related situations the tree does not cover yet. Each changes ONE dimension of the target (or adds one).`);
  lines.push('   Never one the tree already has (the target, the situations next to it or under it).');
  lines.push('   Include at least one look-alike that sounds similar but needs a different answer, and at least one where adding a warning sign changes what a good answer must do.');
  lines.push(`   "parent" is where the new situation belongs: "${parent?.id ?? node.id}" (next to the target)${node.children.length || !parent ? ` or "${node.id}" (under the target)` : ''}.`);
  lines.push('   "rubric" is a DRAFT for a human expert to review: criteria as {"includes": [words]}, {"excludes": [words]} or {"judge": "sentence"}; do not repeat inherited criteria. Never state medical facts as certain.');
  if (stepNames.size) {
    lines.push(`   The system reports the steps it runs. Draft criteria may also check them, using only these names: ${[...stepNames].join(', ')}.`);
    // Examples must not contradict what the target already requires: a step it must never call is
    // only an example for notCalls; the tree's own order rule beats a made-up pair.
    const never = new Set(rubric.flatMap((c) => (c.kind === 'notCalls' ? c.names : [])));
    const usable = [...stepNames].filter((n) => !never.has(n));
    const a = usable[0] ?? [...stepNames][0] ?? 'step';
    const forms = [`{"calls": ["${a}"]}`, `{"notCalls": ["${[...never][0] ?? a}"]}`];
    if (order) forms.push(order);
    else if (usable[1]) forms.push(`{"order": ["${a}", "${usable[1]}"]}`);
    forms.push(example ?? `{"calledWith": {"${a}": {"argumentName": "value"}}}`, `{"maxCalls": {"${a}": 1}}`);
    lines.push(`   For example ${forms.join(', ')}.`);
    lines.push('   A text criterion can check what one step wrote instead of the reply: {"step": name, "includes": [words]}.');
    lines.push('   Without "step", "includes" and "excludes" check the reply the user sees.');
    if (stepWords.size) {
      lines.push('   Words the tree already checks in what a step wrote (copy them exactly, these are codes, not prose):');
      for (const [step, words] of stepWords) lines.push(`   - ${step}: ${[...words].join(', ')}`);
    }
  }
  lines.push('', `Write inputs, titles, "changes", "expected" and criteria in ${language ?? 'the language of the existing cases'}. One rule kind per criterion object. Ids: lowercase letters, digits and hyphens, without the parent's id.`);
  lines.push('', 'JSON shape:');
  lines.push(`{"cases": [{"input": "...", "why": "no diacritics"${below.length ? ', "situation": "(optional) id"' : ''}}],`);
  lines.push(' "leaves": [{"parent": "...", "id": "...", "title": "...", "dims": {"key": "value"}, "changes": "dimension: from -> to", "expected": "how a good answer differs", "rubric": [{"includes": ["..."]}], "cases": ["...", "..."]}]}');
  return lines.join('\n');
}

/** Step names the tree's rules use, the words its text rules check on each step, and a real calledWith rule. */
function stepVocabulary(tree: CaseTree, rootId: string): { names: Set<string>; words: Map<string, Set<string>>; example?: string; order?: string } {
  const names = new Set<string>();
  const words = new Map<string, Set<string>>();
  let example: string | undefined;
  let order: string | undefined;
  for (const n of tree.byId.values()) {
    if (n.id !== rootId && !n.id.startsWith(`${rootId}/`)) continue;
    for (const c of n.rubric) {
      for (const name of stepNamesOf(c)) names.add(name);
      if ((c.kind === 'includes' || c.kind === 'includesAll' || c.kind === 'excludes') && c.step) {
        const set = words.get(c.step) ?? words.set(c.step, new Set()).get(c.step);
        for (const w of c.kind === 'includes' ? c.any : c.kind === 'includesAll' ? c.all : c.none) set?.add(w);
      }
      if (!order && c.kind === 'order') order = JSON.stringify({ order: c.names });
      if (!example && c.kind === 'calledWith' && c.calls[0]) {
        const [k, v] = Object.entries(c.calls[0].args)[0] ?? [];
        if (k !== undefined) example = JSON.stringify({ calledWith: { [c.calls[0].name]: { [k]: v } } });
      }
    }
  }
  return { names, words, ...(example ? { example } : {}), ...(order ? { order } : {}) };
}

/** "Vietnamese" when the cases are written in it; otherwise undefined (the prompt then says "the language of the existing cases"). */
export function languageOf(texts: string[]): string | undefined {
  const given = texts.filter((t) => t.trim());
  if (given.length === 0) return undefined;
  const vi = given.filter((t) => /[ăâđêôơư\u1EA0-\u1EF9]/i.test(t)).length;
  return vi * 2 >= given.length ? 'Vietnamese' : undefined;
}

/** Splits {calls: [...], calledWith: {...}} into one criterion per rule kind, each with the note and step. */
function splitKinds(r: unknown): unknown[] {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return [r];
  const o = r as Record<string, unknown>;
  const kinds = Object.keys(o).filter((k) => k !== 'note' && k !== 'step');
  if (kinds.length < 2) return [r];
  const shared: Record<string, unknown> = {};
  if ('note' in o) shared['note'] = o['note'];
  if ('step' in o) shared['step'] = o['step'];
  return kinds.map((k) => ({ [k]: o[k], ...shared }));
}

const CASE_STYLES = [
  'no diacritics', 'abbreviations or texting slang', 'typos', 'a vague or roundabout description',
  'a long story with irrelevant details', 'regional words', 'mixed languages', 'very short, a few words',
];

/**
 * A criterion as the model must read it: the rule with every value it checks, then the note. A note
 * alone would hide the values (a case could fit the note and still fail the rule), and a text rule on
 * one step must not read as a rule on the reply the user sees.
 */
function describe(c: Criterion): string {
  const { note, ...rest } = c;
  const step = 'step' in rest && typeof rest.step === 'string' ? rest.step : '';
  const bare = { ...rest } as Record<string, unknown>;
  delete bare['step'];
  const rule = criterionLabel(bare as unknown as Criterion);
  return `${step ? `what step ${step} wrote ${rule}` : rule}${note ? ` (${note})` : ''}`;
}

/** Reads the model's reply into a proposal, dropping duplicates and unusable items (listed in `dropped`). */
export function parseExpandReply(text: string, tree: CaseTree, nodeId: string): { cases: ProposedCase[]; leaves: ProposedLeaf[]; dropped: string[] } {
  const dropped: string[] = [];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new UserError(`The expander's reply has no JSON object: ${text.slice(0, 200)}`);
  let raw: { cases?: unknown; leaves?: unknown };
  try {
    raw = JSON.parse(text.slice(start, end + 1)) as typeof raw;
  } catch (e) {
    throw new UserError(`The expander's reply is not valid JSON (${(e as Error).message})`);
  }
  const node = tree.byId.get(nodeId);
  if (!node) throw new UserError(`No node "${nodeId}"`);
  const rootId = node.id.split('/')[0] ?? node.id;
  const vocab = stepVocabulary(tree, rootId);
  const titles = new Map<string, string>();
  for (const n of tree.byId.values()) if (!titles.has(normalize(n.title))) titles.set(normalize(n.title), n.id);
  const seen = new Set(tree.cases.map((c) => normalize(c.messages[c.messages.length - 1]?.content ?? '')));

  const cases: ProposedCase[] = [];
  for (const item of Array.isArray(raw.cases) ? raw.cases : []) {
    const input = typeof item === 'string' ? item : typeof item === 'object' && item && typeof (item as { input?: unknown }).input === 'string' ? (item as { input: string }).input : '';
    const why = typeof item === 'object' && item && typeof (item as { why?: unknown }).why === 'string' ? (item as { why: string }).why : undefined;
    const named = typeof item === 'object' && item && typeof (item as { situation?: unknown }).situation === 'string' ? (item as { situation: string }).situation.trim() : '';
    const situation = named ? situationUnder(tree, node.id, named) : undefined;
    const key = normalize(input);
    if (!key) {
      dropped.push('a case with no text');
      continue;
    }
    if (seen.has(key)) {
      dropped.push(`duplicate case "${input.slice(0, 60)}"`);
      continue;
    }
    seen.add(key);
    if (named && !situation) dropped.push(`case "${input.slice(0, 60)}": "${named}" is not a situation under ${node.id}, so it goes under the target`);
    cases.push({ keep: false, input: input.slice(0, 2000), ...(why ? { why } : {}), ...(situation ? { situation } : {}) });
  }

  const allowedParents = new Set([node.parentId ?? node.id, node.id]);
  const leaves: ProposedLeaf[] = [];
  const taken = new Set(tree.byId.keys());
  for (const item of Array.isArray(raw.leaves) ? raw.leaves : []) {
    if (typeof item !== 'object' || item === null) continue;
    const l = item as Record<string, unknown>;
    const title = typeof l['title'] === 'string' ? l['title'].trim() : '';
    if (!title) {
      dropped.push('a situation with no title');
      continue;
    }
    const same = titles.get(normalize(title));
    if (same) {
      dropped.push(`situation "${title}" is already in the tree as ${same}`);
      continue;
    }
    const parent = typeof l['parent'] === 'string' && allowedParents.has(l['parent']) ? l['parent'] : (node.parentId ?? node.id);
    let id = slug(typeof l['id'] === 'string' && l['id'] ? l['id'] : title);
    // "agent-khoi-tap" under "agent": the parent's name is already in the path.
    const last = slug(parent.slice(parent.lastIndexOf('/') + 1));
    if (last && id.startsWith(`${last}-`) && id.length > last.length + 1) id = id.slice(last.length + 1);
    if (!id) id = 'moi';
    for (let i = 2; taken.has(`${parent}/${id}`); i++) id = `${id.replace(/-\d+$/, '')}-${i}`;
    taken.add(`${parent}/${id}`);
    const dims: Record<string, string> = {};
    if (typeof l['dims'] === 'object' && l['dims'] !== null && !Array.isArray(l['dims'])) for (const [k, v] of Object.entries(l['dims'] as Record<string, unknown>)) dims[k] = String(v);
    const given = l['rubric'];
    // One criterion instead of a list is still read; a plain sentence is a criterion for the judge.
    const rawRubric = Array.isArray(given) ? (given as unknown[]) : given === undefined || given === null ? [] : [given];
    const rubric: Record<string, unknown>[] = [];
    const rejected: { criterion: unknown; error: string }[] = [];
    for (const r0 of rawRubric.flatMap(splitKinds)) {
      const r = typeof r0 === 'string' && r0.trim() ? { judge: r0.trim() } : r0;
      const errors: string[] = [];
      const read = parseRubric([r], 'criterion', errors)[0];
      if (read) {
        rubric.push(r as Record<string, unknown>);
        const odd = read.kind === 'includes' || read.kind === 'includesAll' || read.kind === 'excludes' ? stepWordsUnknown(read, vocab) : '';
        if (odd) dropped.push(`check criterion ${JSON.stringify(r).slice(0, 100)} in "${title}": ${odd}`);
        continue;
      }
      const error = (errors[0] ?? 'not a criterion').replace(/^criterion, rubric 1: /, '');
      rejected.push({ criterion: r, error });
      dropped.push(`unusable criterion ${JSON.stringify(r).slice(0, 100)} in "${title}": ${error}`);
    }
    const leafCases: string[] = [];
    for (const c of Array.isArray(l['cases']) ? l['cases'] : []) {
      const input = typeof c === 'string' ? c : typeof c === 'object' && c && typeof (c as { input?: unknown }).input === 'string' ? (c as { input: string }).input : '';
      const key = normalize(input);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      leafCases.push(input.slice(0, 2000));
    }
    if (leafCases.length === 0) {
      dropped.push(`situation "${title}" has no new case`);
      continue;
    }
    leaves.push({
      keep: false, parent, id, title, dims,
      changes: typeof l['changes'] === 'string' ? l['changes'] : '',
      expected: typeof l['expected'] === 'string' ? l['expected'] : '',
      rubric, ...(rejected.length ? { rejected } : {}), cases: leafCases,
    });
  }
  return { cases, leaves, dropped };
}

/** Why a drafted text rule on a step may never match: a step or words the tree's rules do not know. */
function stepWordsUnknown(c: Criterion & { kind: 'includes' | 'includesAll' | 'excludes' }, vocab: { names: Set<string>; words: Map<string, Set<string>> }): string {
  if (!c.step) return '';
  if (!vocab.names.has(c.step)) return `no rule in the tree checks a step named "${c.step}"`;
  const known = vocab.words.get(c.step);
  if (!known) return '';
  const list = c.kind === 'includes' ? c.any : c.kind === 'includesAll' ? c.all : c.none;
  const unknown = list.filter((w) => !known.has(w));
  return unknown.length ? `the tree never checks ${unknown.map((w) => `"${w}"`).join(', ')} in step ${c.step} (known: ${[...known].join(', ')})` : '';
}

/** The full id of a node below `target` that `name` means (its full id, or its id relative to the target). */
function situationUnder(tree: CaseTree, target: string, name: string): string | undefined {
  const full = name.startsWith(`${target}/`) ? name : `${target}/${name.replace(/^\/+/, '')}`;
  return tree.byId.has(full) ? full : undefined;
}

/** Lowercase id from free text: Vietnamese diacritics removed, words joined by hyphens. */
export function slug(text: string): string {
  const s = normalize(text).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return ID_RE.test(s) ? s : '';
}

export async function expandNode(tree: CaseTree, nodeId: string, provider: Provider, want: ExpandCounts, now = new Date()): Promise<{ proposal: Proposal; dropped: string[] }> {
  const prompt = buildExpandPrompt(tree, nodeId, want);
  let reply;
  try {
    reply = await provider.complete({ system: EXPAND_SYSTEM, messages: [{ role: 'user', content: prompt }] });
  } catch (e) {
    throw new UserError(`The expander model did not answer: ${(e as Error).message}`);
  }
  if (reply.refusal) throw new UserError('The expander model declined to propose cases');
  const parsed = parseExpandReply(reply.text, tree, nodeId);
  return {
    proposal: {
      format: 'casemap-proposal', version: 1, target: nodeId, createdAt: now.toISOString(),
      generatedBy: `${provider.name}${reply.servedBy ? ` / ${reply.servedBy}` : provider.model ? ` / ${provider.model}` : ''}`,
      cases: parsed.cases, leaves: parsed.leaves,
    },
    dropped: parsed.dropped,
  };
}

const PROPOSAL_HEADER = `# casemap proposal: NOTHING here is in the case tree yet.
# Review each item. Set "keep: true" on what you want, edit any text freely
# (inputs, titles, ids, dims, criteria), delete what you do not want, then run:
#   casemap accept <this file>
# To see first which proposed cases the system already fails: casemap try <this file>
# The criteria of new situations were drafted by a model: have them checked by
# someone who knows the domain (for health topics, a clinician) before you rely on them.
`;

/** Writes the proposal for review; `file` picks the name, else one is made from the node and time. */
export function writeProposal(dir: string, proposal: Proposal, file?: string): string {
  mkdirSync(dir, { recursive: true });
  const stamp = proposal.createdAt.replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const base = join(dir, `expand-${slug(proposal.target.replace(/\//g, '-')) || 'node'}-${stamp}`);
  let path = file ?? `${base}.yaml`;
  for (let i = 2; !file && existsSync(path); i++) path = `${base}-${i}.yaml`;
  writeFileSync(path, PROPOSAL_HEADER + '\n' + dump(proposal, { lineWidth: -1, noRefs: true }), 'utf8');
  return path;
}

/**
 * Moves the items marked `keep: true` into the tree as a new attach file under
 * `<cases>/added/`, then checks the whole tree still loads; if not, the file is removed again.
 */
export interface AcceptResult {
  file: string;
  cases: number;
  leaves: number;
  /** Kept cases that were already in the tree. */
  skipped: number;
  /** Ids of new situations changed because the id was taken ("old -> new"). */
  renamed: string[];
}

/** Reads a proposal file, as `expand` wrote it and a person edited it. */
export function readProposal(path: string): Proposal {
  let raw: unknown;
  try {
    raw = load(readFileSync(path, 'utf8'), { filename: path });
  } catch (e) {
    throw new UserError(`Cannot read ${path}: ${(e as Error).message.split('\n')[0]}`);
  }
  const p = raw as Partial<Proposal>;
  if (p?.format !== 'casemap-proposal' || p.version !== 1 || typeof p.target !== 'string') throw new UserError(`${path} is not a casemap proposal`);
  if (!Array.isArray(p.cases)) p.cases = [];
  if (!Array.isArray(p.leaves)) p.leaves = [];
  return p as Proposal;
}

export function acceptProposal(proposalPath: string, casesDir: string, now = new Date()): AcceptResult {
  const p = readProposal(proposalPath);
  const out = join(casesDir, 'added', basename(proposalPath).replace(/\.ya?ml$/i, '.yaml'));
  if (existsSync(out)) throw new UserError(`This proposal was already accepted into ${out}`);

  const before = loadTree(casesDir);
  if (before.errors.length) throw new UserError(`Fix the case tree first (casemap validate):\n  ${before.errors.join('\n  ')}`);
  const tree = before.tree;
  if (!tree.byId.has(p.target)) throw new UserError(`Node "${p.target}" is no longer in the case tree`);

  const known = new Set(tree.cases.map((c) => normalize(c.messages[c.messages.length - 1]?.content ?? '')));
  let skipped = 0;
  const keptCases = p.cases.filter((c) => {
    if (!c || c.keep !== true || typeof c.input !== 'string' || !c.input.trim()) return false;
    const key = normalize(c.input);
    if (known.has(key)) {
      skipped++;
      return false;
    }
    known.add(key);
    return true;
  });
  const keptLeaves = p.leaves.filter((l) => l && l.keep === true);
  if (keptCases.length === 0 && keptLeaves.length === 0) {
    throw new UserError(skipped ? 'Every kept case is already in the tree' : 'Nothing is marked "keep: true" in the proposal');
  }

  const docs: Record<string, unknown>[] = [];
  const casesByNode = new Map<string, string[]>();
  for (const c of keptCases) {
    const where = typeof c.situation === 'string' && c.situation.startsWith(`${p.target}/`) && tree.byId.has(c.situation) ? c.situation : p.target;
    if (typeof c.situation === 'string' && where !== c.situation) throw new UserError(`Case "${c.input.slice(0, 60)}": situation "${c.situation}" is not under ${p.target} in the case tree`);
    casesByNode.set(where, [...(casesByNode.get(where) ?? []), c.input]);
  }
  for (const [where, list] of casesByNode) docs.push({ attach: where, cases: list });
  const byParent = new Map<string, Record<string, unknown>[]>();
  const taken = new Set(tree.byId.keys());
  const renamed: string[] = [];
  for (const l of keptLeaves) {
    if (typeof l.parent !== 'string' || !tree.byId.has(l.parent)) throw new UserError(`Situation "${l.title}": parent "${String(l.parent)}" is not in the case tree`);
    let id = String(l.id ?? '');
    const wanted = id;
    for (let i = 2; taken.has(`${l.parent}/${id}`); i++) id = `${wanted}-${i}`;
    if (id !== wanted) renamed.push(`${wanted} -> ${id}`);
    taken.add(`${l.parent}/${id}`);
    const node: Record<string, unknown> = { id, title: l.title };
    if (l.dims && Object.keys(l.dims).length) node['dims'] = l.dims;
    if (Array.isArray(l.rubric) && l.rubric.length) node['rubric'] = l.rubric;
    node['cases'] = l.cases;
    const list = byParent.get(l.parent) ?? [];
    list.push(node);
    byParent.set(l.parent, list);
  }
  for (const [parent, children] of byParent) docs.push({ attach: parent, children });

  const header = `# Added by casemap accept on ${now.toISOString().slice(0, 10)} from ${basename(proposalPath)}\n# (proposed by ${p.generatedBy || 'a model'}, kept by a person). Criteria of new situations are drafts until a domain expert checks them.\n`;
  mkdirSync(join(casesDir, 'added'), { recursive: true });
  writeFileSync(out, header + '\n' + dump(docs, { lineWidth: -1, noRefs: true }), 'utf8');
  const { errors } = loadTree(casesDir);
  if (errors.length) {
    unlinkSync(out);
    throw new UserError(`The kept items do not fit the tree; nothing was added:\n  ${errors.join('\n  ')}`);
  }
  return { file: out, cases: keptCases.length, leaves: keptLeaves.length, skipped, renamed };
}
