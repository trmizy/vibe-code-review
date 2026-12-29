import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { load } from 'js-yaml';
import { validateArgs } from './args.js';
import { MAX_STEPS } from './criteria.js';
import type { CaseDef, CaseNode, CaseTree, ChatMessage, Criterion, ToolArgs } from './types.js';

/**
 * Case tree: YAML files under the cases folder. Each file holds one node or a list of nodes.
 *
 * A node has an `id`, an optional `title`, `dims` (the dimensions it fixes, e.g. body part),
 * a `rubric` (criteria every case below it must meet; children inherit them), `cases` and `children`.
 *
 * A file can also add to a node defined elsewhere: `attach: <full node id>` with `cases` and/or
 * `children` (no rubric: the node's criteria stay where they were written). `casemap accept` writes
 * such files, so accepted proposals never rewrite the files people wrote by hand.
 */

const NODE_KEYS = new Set(['id', 'title', 'dims', 'rubric', 'cases', 'children']);
const CASE_KEYS = new Set(['id', 'input', 'messages', 'rubric', 'note']);
const ATTACH_KEYS = new Set(['attach', 'cases', 'children']);
const ID_RE = /^[\p{L}\p{N}_.-]+$/u;

export interface LoadResult {
  tree: CaseTree;
  errors: string[];
}

export function loadTree(dir: string): LoadResult {
  const errors: string[] = [];
  const files = listYaml(dir);
  if (files.length === 0) errors.push(`No .yaml files in ${dir}`);
  const roots: CaseNode[] = [];
  const attachments: { target: string; raw: Record<string, unknown>; file: string }[] = [];
  for (const file of files) {
    const rel = relative(dir, file).replace(/\\/g, '/');
    let doc: unknown;
    try {
      doc = load(readFileSync(file, 'utf8'), { filename: rel });
    } catch (e) {
      errors.push(`${rel}: ${(e as Error).message.split('\n')[0]}`);
      continue;
    }
    if (doc === undefined || doc === null) continue;
    const items = Array.isArray(doc) ? doc : [doc];
    for (const item of items) {
      if (isObject(item) && 'attach' in item) {
        const target = item['attach'];
        if (typeof target !== 'string' || !target) errors.push(`${rel}: "attach" must be the full id of a node`);
        else attachments.push({ target, raw: item, file: rel });
        continue;
      }
      const node = parseNode(item, undefined, rel, errors);
      if (node) roots.push(node);
    }
  }
  applyAttachments(roots, attachments, errors);
  return { tree: buildTree(roots, errors), errors };
}

/** Adds the cases and children of `attach` files to their nodes; an attachment may target a node another one added. */
function applyAttachments(roots: CaseNode[], pending: { target: string; raw: Record<string, unknown>; file: string }[], errors: string[]): void {
  if (pending.length === 0) return;
  const byId = new Map<string, CaseNode>();
  const index = (n: CaseNode): void => {
    byId.set(n.id, n);
    n.children.forEach(index);
  };
  roots.forEach(index);
  let left = pending;
  while (left.length > 0) {
    const next: typeof left = [];
    for (const a of left) {
      const node = byId.get(a.target);
      if (!node) {
        next.push(a);
        continue;
      }
      for (const k of Object.keys(a.raw)) if (!ATTACH_KEYS.has(k)) errors.push(`${a.file}: "${k}" is not allowed in an attach file (allowed: ${[...ATTACH_KEYS].join(', ')})`);
      const rawCases = a.raw['cases'];
      if (rawCases !== undefined) {
        if (!Array.isArray(rawCases)) errors.push(`${a.file}: "cases" must be a list`);
        else rawCases.forEach((rc, i) => {
          const c = parseCase(rc, node.id, `${a.file}: case ${i + 1} attached to "${node.id}"`, errors);
          if (c) node.cases.push(c);
        });
      }
      const rawChildren = a.raw['children'];
      if (rawChildren !== undefined) {
        if (!Array.isArray(rawChildren)) errors.push(`${a.file}: "children" must be a list`);
        else for (const rc of rawChildren) {
          const child = parseNode(rc, node.id, a.file, errors);
          if (child) {
            node.children.push(child);
            index(child);
          }
        }
      }
    }
    if (next.length === left.length) {
      for (const a of next) errors.push(`${a.file}: attach target "${a.target}" does not exist`);
      return;
    }
    left = next;
  }
}

/** Builds a tree from already parsed roots (also used by tests). */
export function buildTree(roots: CaseNode[], errors: string[] = []): CaseTree {
  const byId = new Map<string, CaseNode>();
  const cases: CaseDef[] = [];
  const caseIds = new Set<string>();
  const visit = (n: CaseNode): void => {
    if (byId.has(n.id)) errors.push(`${n.file}: node id "${n.id}" is used twice`);
    byId.set(n.id, n);
    for (const c of n.cases) {
      if (caseIds.has(c.id)) errors.push(`${n.file}: case "${c.id}" is listed twice in node "${n.id}"`);
      caseIds.add(c.id);
      cases.push(c);
    }
    n.children.forEach(visit);
  };
  roots.forEach(visit);
  return { roots, byId, cases };
}

/** Criteria a case must meet: those of every ancestor, root first, then the case's own. */
export function effectiveRubric(tree: CaseTree, c: CaseDef): Criterion[] {
  const chain: CaseNode[] = [];
  for (let n = tree.byId.get(c.nodeId); n; n = n.parentId ? tree.byId.get(n.parentId) : undefined) chain.unshift(n);
  return [...chain.flatMap((n) => n.rubric), ...c.rubric];
}

export interface Coverage {
  nodes: number;
  leaves: number;
  cases: number;
  /** Leaves with no case: areas nobody tests yet. */
  empty: string[];
  /** Leaves with fewer cases than the minimum. */
  thin: { id: string; cases: number }[];
}

export function coverage(tree: CaseTree, minCases = 3): Coverage {
  const empty: string[] = [];
  const thin: { id: string; cases: number }[] = [];
  let leaves = 0;
  for (const n of tree.byId.values()) {
    if (n.children.length > 0) continue;
    leaves++;
    if (n.cases.length === 0) empty.push(n.id);
    else if (n.cases.length < minCases) thin.push({ id: n.id, cases: n.cases.length });
  }
  return { nodes: tree.byId.size, leaves, cases: tree.cases.length, empty, thin };
}

function listYaml(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listYaml(full));
    else if (/\.ya?ml$/i.test(name)) out.push(full);
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseNode(raw: unknown, parentId: string | undefined, file: string, errors: string[]): CaseNode | undefined {
  const where = `${file}${parentId ? ` (under "${parentId}")` : ''}`;
  if (!isObject(raw)) {
    errors.push(`${where}: a node must be a mapping with an "id"`);
    return undefined;
  }
  for (const k of Object.keys(raw)) if (!NODE_KEYS.has(k)) errors.push(`${where}: unknown key "${k}" (allowed: ${[...NODE_KEYS].join(', ')})`);
  const key = raw['id'];
  if (typeof key !== 'string' || !ID_RE.test(key)) {
    errors.push(`${where}: node "id" must be letters, digits, "_", "-" or "." (got ${JSON.stringify(key)})`);
    return undefined;
  }
  const id = parentId ? `${parentId}/${key}` : key;
  const title = typeof raw['title'] === 'string' ? raw['title'] : key;
  const dims: Record<string, string> = {};
  if (raw['dims'] !== undefined) {
    if (!isObject(raw['dims'])) errors.push(`${file}: "dims" of "${id}" must be a mapping`);
    else for (const [k, v] of Object.entries(raw['dims'])) dims[k] = String(v);
  }
  const rubric = parseRubric(raw['rubric'], `${file}: node "${id}"`, errors);
  const node: CaseNode = { id, key, title, parentId, dims, rubric, cases: [], children: [], file };
  const rawCases = raw['cases'];
  if (rawCases !== undefined) {
    if (!Array.isArray(rawCases)) errors.push(`${file}: "cases" of "${id}" must be a list`);
    else rawCases.forEach((rc, i) => {
      const c = parseCase(rc, id, `${file}: case ${i + 1} of "${id}"`, errors);
      if (c) node.cases.push(c);
    });
  }
  const rawChildren = raw['children'];
  if (rawChildren !== undefined) {
    if (!Array.isArray(rawChildren)) errors.push(`${file}: "children" of "${id}" must be a list`);
    else for (const rc of rawChildren) {
      const child = parseNode(rc, id, file, errors);
      if (child) node.children.push(child);
    }
  }
  return node;
}

function parseCase(raw: unknown, nodeId: string, where: string, errors: string[]): CaseDef | undefined {
  if (typeof raw === 'string') {
    if (!raw.trim()) {
      errors.push(`${where}: empty input`);
      return undefined;
    }
    const messages: ChatMessage[] = [{ role: 'user', content: raw }];
    return { id: caseId(nodeId, messages), nodeId, messages, rubric: [] };
  }
  if (!isObject(raw)) {
    errors.push(`${where}: a case is a string or a mapping with "input" or "messages"`);
    return undefined;
  }
  for (const k of Object.keys(raw)) if (!CASE_KEYS.has(k)) errors.push(`${where}: unknown key "${k}" (allowed: ${[...CASE_KEYS].join(', ')})`);
  let messages: ChatMessage[] | undefined;
  if (typeof raw['input'] === 'string' && raw['input'].trim()) messages = [{ role: 'user', content: raw['input'] }];
  else if (Array.isArray(raw['messages'])) messages = parseMessages(raw['messages'], where, errors);
  if (!messages) {
    errors.push(`${where}: needs "input" (text) or "messages" (list of {role, content})`);
    return undefined;
  }
  const rubric = parseRubric(raw['rubric'], where, errors);
  const explicit = raw['id'];
  const id = typeof explicit === 'string' && explicit ? `${nodeId}#${explicit}` : caseId(nodeId, messages);
  const c: CaseDef = { id, nodeId, messages, rubric };
  if (typeof raw['note'] === 'string') c.note = raw['note'];
  return c;
}

function parseMessages(raw: unknown[], where: string, errors: string[]): ChatMessage[] | undefined {
  const out: ChatMessage[] = [];
  for (const m of raw) {
    if (!isObject(m) || (m['role'] !== 'user' && m['role'] !== 'assistant') || typeof m['content'] !== 'string') {
      errors.push(`${where}: each message needs role "user" or "assistant" and text "content"`);
      return undefined;
    }
    out.push({ role: m['role'], content: m['content'] });
  }
  if (out.length === 0 || out[out.length - 1]?.role !== 'user') {
    errors.push(`${where}: the last message must come from the user`);
    return undefined;
  }
  return out;
}

/** Id from the conversation text: editing a case's text makes it a new case, reordering does not. */
export function caseId(nodeId: string, messages: ChatMessage[]): string {
  const h = createHash('sha1').update(JSON.stringify(messages)).digest('hex').slice(0, 8);
  return `${nodeId}#${h}`;
}

const LIST_KINDS = { includes: 'any', includesAll: 'all', excludes: 'none' } as const;
const TEXT_KINDS = ['regex', 'notRegex', 'judge'] as const;
const TRACE_KINDS = ['calls', 'notCalls', 'order', 'calledWith', 'notCalledWith', 'maxCalls', 'maxSteps'] as const;
const ARG_KINDS = ['calledWith', 'notCalledWith'] as const;
const ALL_KINDS = 'includes, includesAll, excludes, regex, notRegex, judge, calls, notCalls, order, calledWith, notCalledWith, maxCalls, maxSteps';

export function parseRubric(raw: unknown, where: string, errors: string[]): Criterion[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where}: "rubric" must be a list`);
    return [];
  }
  const out: Criterion[] = [];
  raw.forEach((r, i) => {
    const c = parseCriterion(r, `${where}, rubric ${i + 1}`, errors);
    if (c) out.push(c);
  });
  return out;
}

function parseCriterion(raw: unknown, where: string, errors: string[]): Criterion | undefined {
  if (!isObject(raw)) {
    errors.push(`${where}: a criterion is a mapping such as {includes: [...]} or {judge: "..."}`);
    return undefined;
  }
  const kinds = Object.keys(raw).filter((k) => k !== 'note' && k !== 'step');
  if (kinds.length !== 1) {
    errors.push(`${where}: use exactly one of ${ALL_KINDS} (got ${kinds.join(', ') || 'none'})`);
    return undefined;
  }
  const kind = kinds[0] as string;
  const note = typeof raw['note'] === 'string' ? raw['note'] : undefined;
  const step = raw['step'];
  if (step !== undefined && (typeof step !== 'string' || !step.trim())) {
    errors.push(`${where}: "step" must be the name of an agent or tool`);
    return undefined;
  }
  if (step !== undefined && (TRACE_KINDS as readonly string[]).includes(kind)) {
    errors.push(`${where}: "step" does not go with "${kind}" (it already names steps)`);
    return undefined;
  }
  const value = raw[kind];
  const withNote = <T extends Criterion>(c: T): T => ({ ...c, ...(note ? { note } : {}), ...(step ? { step } : {}) });
  if (kind === 'maxSteps') {
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_STEPS) {
      errors.push(`${where}: "maxSteps" needs a whole number from 1 to ${MAX_STEPS} (casemap keeps at most ${MAX_STEPS} steps of a trace)`);
      return undefined;
    }
    return withNote({ kind: 'maxSteps', max: value as number });
  }
  if (kind === 'maxCalls') {
    const limits: { name: string; max: number }[] = [];
    const entries = isObject(value) ? Object.entries(value) : [];
    for (const [name, max] of entries) {
      if (!name.trim() || !Number.isInteger(max) || (max as number) < 0) {
        errors.push(`${where}: "maxCalls" needs each step name with a whole number of 0 or more, e.g. {maxCalls: {search: 3}} (got ${name}: ${JSON.stringify(max)})`);
        return undefined;
      }
      limits.push({ name, max: max as number });
    }
    if (limits.length === 0) {
      errors.push(`${where}: "maxCalls" needs step names with a limit each, e.g. {maxCalls: {search: 3}}`);
      return undefined;
    }
    return withNote({ kind: 'maxCalls', limits });
  }
  if ((ARG_KINDS as readonly string[]).includes(kind)) {
    const example = `{${kind}: {search: {lang: vi}}}`;
    if (!isObject(value) || Object.keys(value).length === 0) {
      errors.push(`${where}: "${kind}" needs a tool name and its arguments, e.g. ${example}`);
      return undefined;
    }
    const calls: ToolArgs[] = [];
    for (const [name, args] of Object.entries(value)) {
      if (!name.trim() || !isObject(args) || Object.keys(args).length === 0) {
        errors.push(`${where}: "${kind}" needs the arguments of "${name}" as a mapping, e.g. ${example}`);
        return undefined;
      }
      const problems = validateArgs(args);
      if (problems.length) {
        errors.push(...problems.map((p) => `${where}: ${kind} ${name}: ${p}`));
        return undefined;
      }
      calls.push({ name, args });
    }
    return withNote({ kind: kind as 'calledWith' | 'notCalledWith', calls });
  }
  if ((TRACE_KINDS as readonly string[]).includes(kind)) {
    const names = typeof value === 'string' ? [value] : Array.isArray(value) ? value.map(String) : [];
    if (names.length === 0 || names.some((s) => !s.trim()) || (kind === 'order' && names.length < 2)) {
      errors.push(`${where}: "${kind}" needs ${kind === 'order' ? 'two or more step names' : 'a step name or a list of them'}`);
      return undefined;
    }
    return withNote({ kind: kind as 'calls' | 'notCalls' | 'order', names });
  }
  if (kind in LIST_KINDS) {
    const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value.map(String) : [];
    if (list.length === 0 || list.some((s) => !s.trim())) {
      errors.push(`${where}: "${kind}" needs a word or a list of words`);
      return undefined;
    }
    if (kind === 'includes') return withNote({ kind, any: list });
    if (kind === 'includesAll') return withNote({ kind, all: list });
    return withNote({ kind: 'excludes', none: list });
  }
  if ((TEXT_KINDS as readonly string[]).includes(kind)) {
    if (typeof value !== 'string' || !value.trim()) {
      errors.push(`${where}: "${kind}" needs text`);
      return undefined;
    }
    if (kind === 'judge') return withNote({ kind: 'judge', text: value });
    try {
      new RegExp(value, 'iu');
    } catch (e) {
      errors.push(`${where}: bad regular expression: ${(e as Error).message}`);
      return undefined;
    }
    return withNote({ kind: kind as 'regex' | 'notRegex', pattern: value });
  }
  errors.push(`${where}: unknown criterion "${kind}" (use one of ${ALL_KINDS})`);
  return undefined;
}
