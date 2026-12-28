import { randomBytes } from 'node:crypto';
import { criterionLabel } from './criteria.js';
import { diffRuns, type Change, type RunDiff } from './diff.js';
import type { CaseResult, RunFile, RunNode } from './types.js';

/**
 * A single self-contained HTML file: the case tree as a treemap (box size = number of cases,
 * colour = result), with the cases, replies and failed criteria of the clicked box.
 * No network loads; data goes into the page as JSON and onto the screen with textContent.
 */

export type BoxStatus = 'pass' | 'fail' | 'unstable' | 'empty' | 'error';

export interface ReportBox {
  id: string;
  title: string;
  depth: number;
  leaf: boolean;
  /** Percent of the map. */
  x: number;
  y: number;
  w: number;
  h: number;
  status: BoxStatus;
  total: number;
  passing: number;
  /** Cases with no reply (not counted as pass or fail). */
  errors: number;
  regressed: number;
  fixed: number;
}

export interface ReportData {
  run: { id: string; label?: string; createdAt: string; provider: string; model?: string; systemHash: string; harnessHash?: string; repeats: number; passThreshold: number };
  base?: { id: string; systemChanged: boolean; harnessChanged: boolean; changeUnknown: boolean; modelChanged: boolean; regressed: number; fixed: number; notCompared: number; onlyInBase: number; onlyInHead: number };
  totals: { cases: number; passing: number; failing: number; errors: number; unstable: number; emptyLeaves: string[] };
  boxes: ReportBox[];
  nodes: Record<string, { title: string; parentId: string | null; dims: Record<string, string>; rubric: string[] }>;
  cases: ReportCase[];
}

export interface ReportCase {
  id: string;
  nodeId: string;
  messages: { role: string; content: string }[];
  status: 'pass' | 'fail' | 'error';
  passes: number;
  attempts: { output: string; pass: boolean; error?: string; refusal?: boolean; servedBy?: string; fallback?: boolean; checks: { label: string; pass: boolean; detail?: string }[]; trace?: { name: string; type?: string; output?: string }[] }[];
  change?: Change;
}

const W = 1000;
const H = 600;

export function buildReportData(head: RunFile, base?: RunFile): ReportData {
  const diff: RunDiff | undefined = base ? diffRuns(base, head) : undefined;
  const changeById = new Map(diff?.cases.map((c) => [c.id, c.change]) ?? []);
  const children = new Map<string | undefined, RunNode[]>();
  for (const n of head.nodes) {
    const list = children.get(n.parentId) ?? [];
    list.push(n);
    children.set(n.parentId, list);
  }
  const casesByNode = new Map<string, CaseResult[]>();
  for (const c of head.cases) {
    const list = casesByNode.get(c.nodeId) ?? [];
    list.push(c);
    casesByNode.set(c.nodeId, list);
  }

  interface Agg { total: number; passing: number; errors: number; unstable: number; regressed: number; fixed: number; weight: number }
  const agg = new Map<string, Agg>();
  const aggregate = (n: RunNode): Agg => {
    const a: Agg = { total: 0, passing: 0, errors: 0, unstable: 0, regressed: 0, fixed: 0, weight: 0 };
    for (const c of casesByNode.get(n.id) ?? []) {
      a.total++;
      if (c.status === 'pass') a.passing++;
      if (c.status === 'error') a.errors++;
      if (isUnstable(c)) a.unstable++;
      const ch = changeById.get(c.id);
      if (ch === 'regressed') a.regressed++;
      if (ch === 'fixed') a.fixed++;
    }
    const kids = children.get(n.id) ?? [];
    for (const k of kids) {
      const ka = aggregate(k);
      a.total += ka.total;
      a.passing += ka.passing;
      a.errors += ka.errors;
      a.unstable += ka.unstable;
      a.regressed += ka.regressed;
      a.fixed += ka.fixed;
      a.weight += ka.weight;
    }
    // Own cases add weight; an empty leaf still gets a box so the gap is visible.
    a.weight += kids.length === 0 ? Math.max(1, a.total) : (casesByNode.get(n.id)?.length ?? 0);
    agg.set(n.id, a);
    return a;
  };
  const roots = children.get(undefined) ?? [];
  roots.forEach(aggregate);

  const boxes: ReportBox[] = [];
  const place = (nodes: RunNode[], rect: Rect, depth: number): void => {
    const items = nodes.map((n) => ({ n, weight: agg.get(n.id)?.weight ?? 1 }));
    for (const { item, r } of squarify(items, rect)) {
      const n = item.n;
      const a = agg.get(n.id) as Agg;
      const kids = children.get(n.id) ?? [];
      const graded = a.total - a.errors;
      const status: BoxStatus = a.total === 0 ? 'empty' : graded === 0 ? 'error' : a.passing < graded ? 'fail' : a.unstable > 0 ? 'unstable' : 'pass';
      boxes.push({
        id: n.id, title: n.title, depth, leaf: kids.length === 0,
        x: (r.x / W) * 100, y: (r.y / H) * 100, w: (r.w / W) * 100, h: (r.h / H) * 100,
        status, total: a.total, passing: a.passing, errors: a.errors, regressed: a.regressed, fixed: a.fixed,
      });
      if (kids.length > 0) {
        const header = Math.min(28, r.h * 0.3);
        const pad = Math.min(4, r.w * 0.02, r.h * 0.02);
        const inner = { x: r.x + pad, y: r.y + header, w: r.w - 2 * pad, h: r.h - header - pad };
        if (inner.w > 4 && inner.h > 4) place(kids, inner, depth + 1);
      }
    }
  };
  place(roots, { x: 0, y: 0, w: W, h: H }, 0);

  const emptyLeaves = head.nodes.filter((n) => !(children.get(n.id)?.length) && !(casesByNode.get(n.id)?.length)).map((n) => n.id);
  const data: ReportData = {
    run: {
      id: head.id, createdAt: head.createdAt, provider: head.target.provider, systemHash: head.target.systemHash,
      repeats: head.repeats, passThreshold: head.passThreshold,
      ...(head.label ? { label: head.label } : {}),
      ...(head.target.model ? { model: head.target.model } : {}),
      ...(head.target.harnessHash ? { harnessHash: head.target.harnessHash } : {}),
    },
    totals: {
      cases: head.cases.length,
      passing: head.cases.filter((c) => c.status === 'pass').length,
      failing: head.cases.filter((c) => c.status === 'fail').length,
      errors: head.cases.filter((c) => c.status === 'error').length,
      unstable: head.cases.filter(isUnstable).length,
      emptyLeaves,
    },
    boxes,
    nodes: Object.fromEntries(head.nodes.map((n) => [n.id, { title: n.title, parentId: n.parentId ?? null, dims: n.dims, rubric: n.rubric.map(criterionLabel) }])),
    cases: head.cases.map((c) => {
      const rc: ReportCase = {
        id: c.id, nodeId: c.nodeId, messages: c.messages, status: c.status, passes: c.passes,
        attempts: c.attempts.map((a) => ({
          output: a.output, pass: a.pass,
          checks: a.checks.map((k) => (k.detail ? { label: k.label, pass: k.pass, detail: k.detail } : { label: k.label, pass: k.pass })),
          ...(a.error ? { error: a.error } : {}),
          ...(a.refusal ? { refusal: true } : {}),
          ...(a.servedBy ? { servedBy: a.servedBy } : {}),
          ...(a.fallback ? { fallback: true } : {}),
          ...(a.trace ? { trace: a.trace.map((t) => ({ name: t.name, ...(t.type ? { type: t.type } : {}), ...(t.output !== undefined ? { output: t.output.slice(0, 2000) } : {}) })) } : {}),
        })),
      };
      const ch = changeById.get(c.id);
      if (ch) rc.change = ch;
      return rc;
    }),
  };
  if (diff) {
    data.base = {
      id: diff.base, systemChanged: diff.systemChanged, harnessChanged: diff.harnessChanged, changeUnknown: diff.changeUnknown, modelChanged: diff.modelChanged,
      regressed: diff.regressed.length, fixed: diff.fixed.length, notCompared: diff.notCompared.length, onlyInBase: diff.onlyInBase.length, onlyInHead: diff.onlyInHead.length,
    };
  }
  return data;
}

function isUnstable(c: CaseResult): boolean {
  const replied = c.attempts.length - (c.errors ?? 0);
  return c.passes > 0 && c.passes < replied;
}

interface Rect { x: number; y: number; w: number; h: number }

/** Squarified treemap (Bruls, Huizing, van Wijk). Order is by weight, then by input order. */
export function squarify<T extends { weight: number }>(items: T[], rect: Rect): { item: T; r: Rect }[] {
  const out: { item: T; r: Rect }[] = [];
  const total = items.reduce((s, i) => s + i.weight, 0);
  if (total <= 0 || rect.w <= 0 || rect.h <= 0) return out;
  const scale = (rect.w * rect.h) / total;
  const queue = items.map((item, i) => ({ item, area: item.weight * scale, i })).sort((a, b) => b.area - a.area || a.i - b.i);
  let { x, y, w, h } = rect;
  const worst = (row: { area: number }[], side: number): number => {
    const s = row.reduce((t, r) => t + r.area, 0);
    let max = 0;
    for (const r of row) max = Math.max(max, (side * side * r.area) / (s * s), (s * s) / (side * side * r.area));
    return max;
  };
  while (queue.length > 0) {
    const side = Math.min(w, h);
    const row = [queue.shift() as (typeof queue)[number]];
    while (queue.length > 0 && worst([...row, queue[0] as (typeof queue)[number]], side) <= worst(row, side)) row.push(queue.shift() as (typeof queue)[number]);
    const s = row.reduce((t, r) => t + r.area, 0);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const r of row) {
        const ch = r.area / cw;
        out.push({ item: r.item, r: { x, y: cy, w: cw, h: ch } });
        cy += ch;
      }
      x += cw;
      w -= cw;
    } else {
      const rh = s / w;
      let cx = x;
      for (const r of row) {
        const cw = r.area / rh;
        out.push({ item: r.item, r: { x: cx, y, w: cw, h: rh } });
        cx += cw;
      }
      y += rh;
      h -= rh;
    }
  }
  return out;
}

/** JSON that is safe inside a <script> element. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function renderReport(head: RunFile, base?: RunFile): string {
  const data = buildReportData(head, base);
  const nonce = randomBytes(16).toString('base64');
  const title = `casemap: ${head.label ?? head.id}`.replace(/[<>&"]/g, '');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">${CSS}</style>
</head>
<body>
<header id="top"></header>
<main>
<section id="mapwrap"><div id="map" role="tree" aria-label="Case tree"></div><p id="legend"></p></section>
<aside id="panel"></aside>
</main>
<script type="application/json" id="data">${scriptJson(data)}</script>
<script nonce="${nonce}">${APP}</script>
</body>
</html>
`;
}

const CSS = `
:root { color-scheme: light dark; --bg: #f7f7f5; --fg: #1d1d1b; --muted: #6b6b66; --line: #d9d9d4; --card: #fff;
  --pass: #2f8f5b; --fail: #c8463d; --unstable: #c98a14; --empty: #9a9a94; --error: #7c5cc4; --focus: #2563eb; }
@media (prefers-color-scheme: dark) { :root { --bg: #161615; --fg: #ececea; --muted: #a3a39d; --line: #34342f; --card: #1f1f1d;
  --pass: #3fae74; --fail: #e0645a; --unstable: #e0a83a; --empty: #74746e; --error: #a68be8; --focus: #6d9bff; } }
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); }
header { padding: 14px 20px 10px; border-bottom: 1px solid var(--line); }
header h1 { font-size: 16px; margin: 0 0 4px; }
.meta { color: var(--muted); font-size: 12.5px; }
.stats { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 8px; }
.stat b { font-variant-numeric: tabular-nums; }
.stat.bad b { color: var(--fail); } .stat.good b { color: var(--pass); } .stat.warn b { color: var(--unstable); } .stat.err b { color: var(--error); }
main { display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 16px; padding: 16px 20px; align-items: start; }
@media (max-width: 960px) { main { grid-template-columns: 1fr; } }
#map { position: relative; width: 100%; aspect-ratio: ${W} / ${H}; background: var(--card); border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
.box { position: absolute; border: 1px solid var(--bg); border-radius: 3px; overflow: hidden; cursor: pointer; padding: 3px 5px; font-size: 12px; line-height: 1.25; }
.box:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.box.parent { background: color-mix(in srgb, var(--line) 35%, transparent); }
.box.leaf.pass { background: color-mix(in srgb, var(--pass) 30%, var(--card)); }
.box.leaf.fail { background: color-mix(in srgb, var(--fail) 32%, var(--card)); }
.box.leaf.unstable { background: color-mix(in srgb, var(--unstable) 32%, var(--card)); }
.box.leaf.error { background: color-mix(in srgb, var(--error) 28%, var(--card)); }
.box.leaf.empty { background: repeating-linear-gradient(135deg, var(--card) 0 6px, color-mix(in srgb, var(--empty) 18%, var(--card)) 6px 12px); color: var(--muted); }
.box.regressed { box-shadow: inset 0 0 0 3px var(--fail); }
.box.selected { box-shadow: inset 0 0 0 2px var(--focus); }
.box.regressed.selected { box-shadow: inset 0 0 0 3px var(--fail), inset 0 0 0 5px var(--focus); }
.box .t { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
.box .n { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.box .flag { color: var(--fail); font-weight: 700; }
.box.parent { padding: 4px 6px; }
.box.parent .t { display: inline; }
.box.parent .n { margin-left: 8px; font-size: 11.5px; }
#legend { color: var(--muted); font-size: 12px; margin: 8px 2px 0; display: flex; flex-wrap: wrap; gap: 4px 14px; }
.sw { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }
.sw.pass { background: var(--pass); } .sw.fail { background: var(--fail); } .sw.unstable { background: var(--unstable); } .sw.empty { background: var(--empty); } .sw.error { background: var(--error); }
.sw.reg { background: transparent; box-shadow: inset 0 0 0 2px var(--fail); }
#panel { background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: 14px 16px; max-height: calc(100vh - 140px); overflow: auto; }
#panel h2 { font-size: 15px; margin: 0 0 2px; }
#panel h3 { font-size: 12px; text-transform: none; color: var(--muted); margin: 14px 0 6px; font-weight: 600; }
.crumbs { display: flex; flex-wrap: wrap; gap: 2px 4px; font-size: 12px; margin-bottom: 8px; }
button { font: inherit; color: inherit; background: none; border: 1px solid var(--line); border-radius: 4px; padding: 3px 8px; cursor: pointer; min-height: 26px; }
button:hover { border-color: var(--muted); } button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.crumbs button { border: none; padding: 2px 4px; color: var(--focus); min-height: 0; }
ul.plain { list-style: none; padding: 0; margin: 0; }
ul.plain li { margin: 3px 0; }
.dims { display: flex; flex-wrap: wrap; gap: 4px; }
.chip { font-size: 11.5px; border: 1px solid var(--line); border-radius: 10px; padding: 1px 8px; color: var(--muted); }
.case { border: 1px solid var(--line); border-radius: 5px; padding: 8px 10px; margin: 8px 0; }
.case.fail { border-color: color-mix(in srgb, var(--fail) 55%, var(--line)); }
.case.error { border-color: color-mix(in srgb, var(--error) 55%, var(--line)); }
.tag.error { color: var(--error); }
.case .q { font-weight: 600; white-space: pre-wrap; }
.case .tag { font-size: 11.5px; font-weight: 600; margin-left: 6px; }
.tag.regressed, .tag.fail { color: var(--fail); } .tag.fixed, .tag.pass { color: var(--pass); }
.attempt { margin-top: 6px; padding-top: 6px; border-top: 1px dashed var(--line); }
.reply { white-space: pre-wrap; color: var(--fg); font-size: 13px; background: color-mix(in srgb, var(--line) 25%, transparent); border-radius: 4px; padding: 6px 8px; margin: 4px 0; }
.trace { margin: 4px 0; font-size: 12.5px; } .trace summary { cursor: pointer; color: var(--muted); } .trace .step { margin-left: 12px; }
.check { font-size: 12.5px; } .check.no { color: var(--fail); } .check.yes { color: var(--muted); }
.muted { color: var(--muted); }
.links button { margin: 2px 4px 2px 0; text-align: left; }
`;

/* Browser code, kept free of innerHTML: every value is set with textContent. */
const APP = `
(function () {
  'use strict';
  var data = JSON.parse(document.getElementById('data').textContent);
  var map = document.getElementById('map');
  var panel = document.getElementById('panel');
  var boxEls = {};
  var selected = null;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function stat(label, value, cls) {
    var s = el('span', 'stat' + (cls ? ' ' + cls : ''));
    s.appendChild(el('b', null, value));
    s.appendChild(document.createTextNode(' ' + label));
    return s;
  }
  function lastUser(c) {
    for (var i = c.messages.length - 1; i >= 0; i--) if (c.messages[i].role === 'user') return c.messages[i].content;
    return '';
  }

  // Header
  var top = document.getElementById('top');
  var r = data.run;
  top.appendChild(el('h1', null, 'casemap: ' + (r.label || r.id)));
  var meta = r.provider + (r.model ? ' / ' + r.model : '') + ' \\u00b7 prompt ' + r.systemHash + (r.harnessHash ? ' \\u00b7 harness ' + r.harnessHash : '') + ' \\u00b7 ' + r.repeats + ' attempt(s) per case \\u00b7 ' + new Date(r.createdAt).toLocaleString();
  if (data.base) meta += ' \\u00b7 compared with ' + data.base.id + (!data.base.changeUnknown && data.base.systemChanged ? ' (prompt changed)' : '') + (data.base.harnessChanged ? ' (harness code changed)' : '') + (data.base.modelChanged ? ' (model changed)' : '');
  top.appendChild(el('div', 'meta', meta));
  var stats = el('div', 'stats');
  stats.appendChild(stat('passing', data.totals.passing + '/' + (data.totals.cases - data.totals.errors), 'good'));
  stats.appendChild(stat('failing', data.totals.failing, data.totals.failing ? 'bad' : ''));
  if (data.totals.errors) stats.appendChild(stat('could not run (error)', data.totals.errors, 'err'));
  stats.appendChild(stat('unstable', data.totals.unstable, data.totals.unstable ? 'warn' : ''));
  stats.appendChild(stat('leaves with no case', data.totals.emptyLeaves.length, data.totals.emptyLeaves.length ? 'warn' : ''));
  if (data.base) {
    stats.appendChild(stat('broke since last run', data.base.regressed, data.base.regressed ? 'bad' : 'good'));
    stats.appendChild(stat('fixed', data.base.fixed, data.base.fixed ? 'good' : ''));
  }
  top.appendChild(stats);

  // Legend
  var legend = document.getElementById('legend');
  [['pass', 'all cases pass'], ['fail', 'some case fails'], ['unstable', 'passes only sometimes'], ['error', 'no reply (error)'], ['empty', 'no case yet'], ['reg', 'broke since the compared run']].forEach(function (p) {
    var s = el('span');
    s.appendChild(el('span', 'sw ' + p[0]));
    s.appendChild(document.createTextNode(p[1]));
    legend.appendChild(s);
  });

  // Map
  data.boxes.slice().sort(function (a, b) { return a.depth - b.depth; }).forEach(function (b) {
    var d = el('div', 'box ' + (b.leaf ? 'leaf ' + b.status : 'parent') + (b.regressed ? ' regressed' : ''));
    d.style.left = b.x + '%'; d.style.top = b.y + '%'; d.style.width = b.w + '%'; d.style.height = b.h + '%';
    d.tabIndex = 0;
    d.setAttribute('role', 'treeitem');
    var graded = b.total - b.errors;
    var label = b.title + ': ' + (b.total ? b.passing + ' of ' + graded + ' passing' + (b.errors ? ', ' + b.errors + ' error' : '') : 'no case') + (b.regressed ? ', ' + b.regressed + ' broke' : '');
    d.setAttribute('aria-label', label);
    d.title = label;
    var t = el('span', 't', b.title);
    if (b.regressed) { t.appendChild(document.createTextNode(' ')); t.appendChild(el('span', 'flag', '\\u2193' + b.regressed)); }
    d.appendChild(t);
    d.appendChild(el('span', 'n', b.total ? b.passing + '/' + graded + (b.errors ? ' \\u00b7 ' + b.errors + ' err' : '') : 'no case'));
    d.addEventListener('click', function (ev) { ev.stopPropagation(); show(b.id); });
    d.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); show(b.id); } });
    boxEls[b.id] = d;
    map.appendChild(d);
  });

  function casesUnder(id) {
    return data.cases.filter(function (c) { return c.nodeId === id || c.nodeId.indexOf(id + '/') === 0; });
  }

  function caseCard(c) {
    var card = el('div', 'case ' + c.status);
    var q = el('div', 'q', lastUser(c));
    card.appendChild(q);
    var line = el('div', 'muted');
    var errs = c.attempts.filter(function (a) { return a.error; }).length;
    line.appendChild(document.createTextNode(c.nodeId + ' \\u00b7 ' + c.passes + '/' + (c.attempts.length - errs) + ' attempts pass' + (errs ? ', ' + errs + ' error' : '')));
    line.appendChild(el('span', 'tag ' + c.status, c.status.toUpperCase()));
    if (c.change === 'regressed') line.appendChild(el('span', 'tag regressed', 'BROKE'));
    if (c.change === 'fixed') line.appendChild(el('span', 'tag fixed', 'FIXED'));
    card.appendChild(line);
    c.attempts.forEach(function (a, i) {
      var box = el('div', 'attempt');
      var head = (c.attempts.length > 1 ? 'Attempt ' + (i + 1) + ': ' : '') + (a.pass ? 'pass' : 'fail');
      if (a.servedBy) head += ' \\u00b7 ' + a.servedBy;
      if (a.fallback) head += ' (fallback model answered)';
      box.appendChild(el('div', 'muted', head));
      if (a.error) box.appendChild(el('div', 'check no', 'Error: ' + a.error));
      else if (a.refusal) box.appendChild(el('div', 'check no', 'The model declined to answer.'));
      else box.appendChild(el('div', 'reply', a.output));
      if (a.trace && a.trace.length) {
        var steps = el('details', 'trace');
        steps.appendChild(el('summary', null, 'Steps (' + a.trace.length + '): ' + a.trace.map(function (t) { return t.name; }).join(' \u2192 ')));
        a.trace.forEach(function (t) {
          var row = el('div', 'step');
          row.appendChild(el('div', 'muted', t.name + (t.type ? ' \u00b7 ' + t.type : '')));
          if (t.output) row.appendChild(el('div', 'reply', t.output));
          steps.appendChild(row);
        });
        box.appendChild(steps);
      }
      a.checks.forEach(function (k) {
        if (k.pass && a.pass) return;
        box.appendChild(el('div', 'check ' + (k.pass ? 'yes' : 'no'), (k.pass ? '\\u2713 ' : '\\u2717 ') + k.label + (k.detail ? ' (' + k.detail + ')' : '')));
      });
      card.appendChild(box);
    });
    return card;
  }

  function show(id) {
    if (selected && boxEls[selected]) boxEls[selected].classList.remove('selected');
    selected = id;
    if (id && boxEls[id]) boxEls[id].classList.add('selected');
    panel.textContent = '';
    if (!id) return overview();
    var n = data.nodes[id];
    var crumbs = el('nav', 'crumbs');
    var all = el('button', null, 'All'); all.addEventListener('click', function () { show(null); }); crumbs.appendChild(all);
    var chain = []; for (var p = n.parentId; p; p = data.nodes[p] && data.nodes[p].parentId) chain.unshift(p);
    chain.forEach(function (pid) { crumbs.appendChild(el('span', 'muted', '/')); var b = el('button', null, data.nodes[pid].title); b.addEventListener('click', function () { show(pid); }); crumbs.appendChild(b); });
    panel.appendChild(crumbs);
    panel.appendChild(el('h2', null, n.title));
    panel.appendChild(el('div', 'muted', id));
    var dims = Object.keys(n.dims);
    if (dims.length) { var dl = el('div', 'dims'); dims.forEach(function (k) { dl.appendChild(el('span', 'chip', k + ': ' + n.dims[k])); }); panel.appendChild(dl); }
    var rules = []; chain.concat([id]).forEach(function (nid) { data.nodes[nid].rubric.forEach(function (t) { rules.push({ t: t, from: nid }); }); });
    if (rules.length) {
      panel.appendChild(el('h3', null, 'Criteria (inherited from parents included)'));
      var ul = el('ul', 'plain');
      rules.forEach(function (x) { ul.appendChild(el('li', null, x.t + (x.from !== id ? '  \\u2190 ' + data.nodes[x.from].title : ''))); });
      panel.appendChild(ul);
    }
    var cs = casesUnder(id);
    var sorted = cs.slice().sort(function (a, b) { return rank(a) - rank(b); });
    panel.appendChild(el('h3', null, cs.length ? 'Cases (' + cs.length + ')' : 'Cases'));
    if (!cs.length) panel.appendChild(el('p', 'muted', 'No case here yet. Add a few ways a user might say this so the area is covered.'));
    sorted.forEach(function (c) { panel.appendChild(caseCard(c)); });
  }
  function rank(c) { return c.change === 'regressed' ? 0 : c.status === 'fail' ? 1 : c.status === 'error' ? 2 : c.change === 'fixed' ? 3 : 4; }

  function overview() {
    panel.appendChild(el('h2', null, 'Overview'));
    panel.appendChild(el('p', 'muted', 'Click a box to see its cases, the replies and the criteria they missed.'));
    function list(title, items, empty) {
      panel.appendChild(el('h3', null, title));
      if (!items.length) { panel.appendChild(el('p', 'muted', empty)); return; }
      var wrap = el('div', 'links');
      items.forEach(function (it) { var b = el('button', null, it.label); b.addEventListener('click', function () { show(it.id); }); wrap.appendChild(b); });
      panel.appendChild(wrap);
    }
    if (data.base) {
      var reg = data.cases.filter(function (c) { return c.change === 'regressed'; });
      list('Broke since ' + data.base.id, reg.map(function (c) { return { id: c.nodeId, label: data.nodes[c.nodeId].title + ': ' + lastUser(c) }; }), 'Nothing that passed before fails now.');
    }
    var fail = data.cases.filter(function (c) { return c.status === 'fail' && c.change !== 'regressed'; });
    list('Failing', fail.map(function (c) { return { id: c.nodeId, label: data.nodes[c.nodeId].title + ': ' + lastUser(c) }; }), 'No failing case.');
    var err = data.cases.filter(function (c) { return c.status === 'error'; });
    if (err.length) list('Could not run (no reply; not counted as pass or fail)', err.map(function (c) { return { id: c.nodeId, label: data.nodes[c.nodeId].title + ': ' + lastUser(c) }; }), '');
    list('Leaves with no case', data.totals.emptyLeaves.map(function (id) { return { id: id, label: data.nodes[id].title }; }), 'Every leaf has at least one case.');
  }

  map.addEventListener('click', function () { show(null); });
  show(null);
})();
`;
