import {
  findRoute,
  impactReport,
  L,
  plural,
  routeNodes,
  staticLimitsNote,
  type ChangesPayload,
  type CodeEdge,
  type CodeGraph,
  type CodeNode,
  type ImpactEntry,
  type ImpactReport,
} from '@codemap/core';
import { clear, el, icon } from './dom.js';

/**
 * Các màn hình phân tích ở cột bên phải: "Sửa thì ảnh hưởng gì", "Chỉ đường", "Vừa sửa".
 * Mỗi màn hình trả về lớp phủ để tô lên bản đồ.
 */

export interface Overlay {
  tint: Map<string, string>;
  path?: readonly CodeEdge[];
}

export interface AnalysisCallbacks {
  onFly(id: string): void;
  onOpenAt(file: string, line: number): void;
  onExtractRoute(from: string, to: string): void;
  onRefreshChanges(): void;
  onClose(): void;
}

const DEPTH_COLORS = ['rgba(249, 115, 22, 0.75)', 'rgba(249, 115, 22, 0.5)', 'rgba(249, 115, 22, 0.3)'];
const CHANGED_COLOR = 'rgba(168, 85, 247, 0.8)';
const ADDED_COLOR = 'rgba(34, 197, 94, 0.75)';
const ROUTE_COLOR = 'rgba(55, 148, 255, 0.45)';
/** Số mục tối đa mỗi danh sách (bản đồ vẫn tô đủ). */
const MAX_ITEMS = 200;

const edgeVerb = (kind: string): string =>
  ({
    calls: L('gọi', 'calls'),
    handles: L('xử lý bằng', 'is handled by'),
    uses: L('dùng', 'uses'),
    tests: L('test', 'tests'),
    reads: L('đọc', 'reads'),
    writes: L('ghi', 'writes'),
    imports: L('import', 'imports'),
  })[kind] ?? kind;

function depthColor(depth: number): string {
  return DEPTH_COLORS[Math.min(depth, DEPTH_COLORS.length) - 1] ?? DEPTH_COLORS[DEPTH_COLORS.length - 1] ?? '';
}

function label(n: CodeNode | undefined, fallback = ''): string {
  if (!n) return fallback;
  return n.kind === 'file' || n.kind === 'folder' ? n.file : n.qualifiedName;
}

export class AnalysisView {
  readonly root: HTMLElement;

  constructor(private readonly callbacks: AnalysisCallbacks) {
    this.root = el('aside', { className: 'details analysis', attrs: { 'aria-label': L('Phân tích', 'Analysis'), tabindex: '-1', hidden: '' } });
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  close(): void {
    this.root.hidden = true;
    clear(this.root);
  }

  // ---------- Ảnh hưởng ----------

  showImpact(graph: CodeGraph, id: string): Overlay {
    const node = graph.node(id);
    const report = impactReport(graph, [id]);
    this.begin(L(`Sửa ${label(node, id)} thì ảnh hưởng gì`, `Impact of changing ${label(node, id)}`));
    this.root.appendChild(this.summary(report));
    this.impactLists(graph, report);
    this.limits();
    this.focus();
    return this.impactOverlay(report, new Map([[id, CHANGED_COLOR]]));
  }

  // ---------- Chỉ đường ----------

  showRoute(graph: CodeGraph, fromId: string, toId: string): Overlay {
    const a = label(graph.node(fromId), fromId);
    const b = label(graph.node(toId), toId);
    const route = findRoute(graph, fromId, toId);
    this.begin(`${L('Chỉ đường', 'Route')}: ${a} → ${b}`);
    const tint = new Map<string, string>([
      [fromId, ROUTE_COLOR],
      [toId, ROUTE_COLOR],
    ]);
    if (route.direction === 'none') {
      this.root.appendChild(el('p', { className: 'analysis-note', text: L(`Không có đường nào giữa ${a} và ${b}, đã thử cả hai chiều.`, `No route between ${a} and ${b}, tried both directions.`) }));
      this.limits();
      this.focus();
      return { tint };
    }
    if (route.direction === 'reverse') {
      this.root.appendChild(el('p', { className: 'analysis-note', text: L(`Không có đường từ ${a} tới ${b}. Có đường theo chiều ngược lại, từ ${b} tới ${a}:`, `No route from ${a} to ${b}. There is one the other way, from ${b} to ${a}:`) }));
    }
    if (route.inferred) this.root.appendChild(el('p', { className: 'muted', text: L('Đường đi có liên kết suy đoán (nét đứt).', 'The route uses inferred links (dashed).') }));
    const list = el('ol', { className: 'route-steps' });
    for (const e of route.steps) {
      const from = graph.node(e.from);
      const to = graph.node(e.to);
      const evidence = el('button', { className: 'link evidence', text: `${e.evidence.file}:${e.evidence.line}`, title: L('Mở dòng chứng minh liên kết', 'Open the line that proves this link') });
      evidence.addEventListener('click', () => this.callbacks.onOpenAt(e.evidence.file, e.evidence.line));
      list.appendChild(
        el('li', {}, [
          this.nodeButton(from, e.from),
          el('span', { className: 'route-verb', text: ` ${edgeVerb(e.kind)} ` }),
          this.nodeButton(to, e.to),
          el('div', { className: 'route-evidence' }, [el('span', { className: 'muted', text: L('tại ', 'at ') }), evidence, e.confidence === 'inferred' ? el('span', { className: 'inferred', text: L(' suy đoán', ' inferred') }) : null]),
        ]),
      );
    }
    this.root.appendChild(el('h3', { text: L(`${route.steps.length} chặng`, `${route.steps.length} ${route.steps.length === 1 ? 'step' : 'steps'}`) }));
    this.root.appendChild(list);
    const start = route.direction === 'forward' ? fromId : toId;
    const end = route.direction === 'forward' ? toId : fromId;
    const extract = el('button', { className: 'primary', text: L('Trích xuất đường đi', 'Extract route') });
    extract.addEventListener('click', () => this.callbacks.onExtractRoute(start, end));
    this.root.appendChild(extract);
    this.limits();
    this.focus();
    for (const id of routeNodes(route.steps)) tint.set(id, ROUTE_COLOR);
    return { tint, path: route.steps };
  }

  // ---------- Vừa sửa ----------

  showChangesLoading(): Overlay {
    this.begin(L('Vừa sửa (so với HEAD)', 'Recent changes (vs HEAD)'));
    this.root.appendChild(el('p', { className: 'muted', text: L('Đang so code hiện tại với commit HEAD…', 'Comparing the current code with commit HEAD…') }));
    this.focus();
    return { tint: new Map() };
  }

  showChanges(graph: CodeGraph, report: ChangesPayload): Overlay {
    this.begin(L('Vừa sửa (so với HEAD)', 'Recent changes (vs HEAD)'));
    const refresh = el('button', { text: L('Làm mới', 'Refresh'), title: L('So lại với HEAD', 'Compare with HEAD again') });
    refresh.addEventListener('click', () => this.callbacks.onRefreshChanges());
    this.root.appendChild(el('div', { className: 'details-actions' }, [refresh]));
    if (report.status !== 'ok') {
      this.root.appendChild(el('p', { className: 'analysis-note', text: report.message ?? L('Không đọc được thay đổi.', 'Could not read the changes.') }));
      this.focus();
      return { tint: new Map() };
    }
    if (report.message) this.root.appendChild(el('p', { className: 'muted', text: report.message }));
    if (report.noCommits) this.root.appendChild(el('p', { className: 'muted', text: L('Repo chưa có commit nào: mọi file được coi là mới.', 'The repository has no commits yet: every file counts as new.') }));

    const changed = report.changed.filter((c) => graph.node(c.id));
    if (changed.length === 0 && report.deleted.length === 0) {
      this.root.appendChild(el('p', { text: report.files.length
          ? L(`${report.files.length} file đổi nhưng không đụng hàm nào trên bản đồ.`, `${plural(report.files.length, 'file')} changed but no function on the map was touched.`)
          : L('Không có thay đổi nào so với HEAD.', 'No changes compared with HEAD.') }));
      this.fileList(report);
      this.limits();
      this.focus();
      return { tint: new Map() };
    }
    const modified = changed.filter((c) => c.change === 'modified');
    const added = changed.filter((c) => c.change === 'added');
    const isSymbol = (id: string) => {
      const k = graph.node(id)?.kind;
      return k !== 'file' && k !== 'folder';
    };
    this.root.appendChild(
      el('p', {
        className: 'analysis-summary',
        text: L(
          `${modified.filter((c) => isSymbol(c.id)).length} hàm bị sửa · ${added.filter((c) => isSymbol(c.id)).length} hàm mới · ${report.deleted.length} hàm bị xoá · ${report.files.length} file`,
          `${modified.filter((c) => isSymbol(c.id)).length} changed · ${added.filter((c) => isSymbol(c.id)).length} new · ${plural(report.deleted.length, 'deleted function')} · ${plural(report.files.length, 'file')}`,
        ),
      }),
    );

    // Hàm bị xoá mà vẫn còn nơi gọi: lỗi dễ gặp nhất sau khi AI đổi tên/xoá hàm.
    const broken = report.deleted.filter((d) => d.stillCalledBy.length > 0);
    if (broken.length > 0) {
      this.root.appendChild(el('h3', { className: 'warn', text: `${L('Hàm bị xoá nhưng vẫn còn nơi gọi', 'Deleted functions that are still called')} (${broken.length})` }));
      const list = el('ul', { className: 'links' });
      for (const d of broken) {
        const item = el('li', { className: 'deleted-item' }, [el('div', { className: 'link-name', text: `${d.qualifiedName} (${d.file}:${d.line} ${L('ở HEAD', 'at HEAD')})` })]);
        for (const c of d.stillCalledBy) {
          const b = el('button', { className: 'link', text: `→ ${label(graph.node(c.id), c.file)} — ${c.file}:${c.line}` });
          b.addEventListener('click', () => this.callbacks.onOpenAt(c.file, c.line));
          item.appendChild(b);
        }
        list.appendChild(item);
      }
      this.root.appendChild(list);
    }
    const gone = report.deleted.filter((d) => d.stillCalledBy.length === 0);
    if (gone.length > 0) {
      this.root.appendChild(el('h3', { text: `${L('Hàm bị xoá, không thấy nơi gọi', 'Deleted functions with no callers found')} (${gone.length})` }));
      const list = el('ul', { className: 'links' });
      for (const d of gone) list.appendChild(el('li', { className: 'muted', text: `${d.qualifiedName} — ${d.file}:${d.line} ${L('ở HEAD', 'at HEAD')}` }));
      this.root.appendChild(list);
    }

    // AI đã đụng hàm nào, gom theo file để dễ thấy phần ngoài phạm vi yêu cầu.
    this.root.appendChild(el('h3', { text: L(`Đã đụng (${changed.length}) — xem có chỗ nào ngoài phạm vi yêu cầu`, `Touched (${changed.length}) — check for anything outside the requested scope`) }));
    const byFile = new Map<string, typeof changed>();
    for (const c of changed) {
      const file = graph.node(c.id)?.file ?? '';
      byFile.set(file, [...(byFile.get(file) ?? []), c]);
    }
    for (const [file, items] of [...byFile.entries()].sort()) {
      const list = el('ul', { className: 'links' });
      for (const c of items) {
        const n = graph.node(c.id);
        const b = this.nodeButton(n, c.id, c.change === 'added' ? L('mới', 'new') : L('sửa', 'edited'));
        list.appendChild(el('li', {}, [b]));
      }
      this.root.appendChild(el('div', { className: 'file-group' }, [el('div', { className: 'file-group-name', text: file }), list]));
    }

    // Vùng ảnh hưởng gộp của mọi hàm bị đổi.
    const report2 = impactReport(
      graph,
      changed.map((c) => c.id),
    );
    const changedRoutes = changed.map((c) => graph.node(c.id)).filter((n): n is CodeNode => n?.kind === 'route');
    const changedTests = changed.map((c) => graph.node(c.id)).filter((n): n is CodeNode => !!n && n.isTest && n.kind !== 'file');
    const apis = [...changedRoutes.map((n) => ({ node: n, note: L('bị sửa trực tiếp', 'changed directly') })), ...report2.certain.filter((e) => e.category === 'api').map((e) => ({ node: e.node, note: this.via(graph, e) }))];
    const tests = [...changedTests.map((n) => ({ node: n, note: L('bị sửa trực tiếp', 'changed directly') })), ...report2.certain.filter((e) => e.category === 'test').map((e) => ({ node: e.node, note: this.via(graph, e) }))];
    this.simpleList(`${L('API nên thử lại', 'APIs to retest')} (${apis.length})`, apis, L('Không thấy API nào dẫn tới phần đã sửa.', 'No API leads to the changed code.'));
    this.simpleList(`${L('Test nên chạy', 'Tests to run')} (${tests.length})`, tests, L('Không thấy test nào gọi tới phần đã sửa.', 'No test calls the changed code.'));
    const code = report2.certain.filter((e) => e.category === 'code');
    this.simpleList(
      `${L('Code khác bị ảnh hưởng', 'Other affected code')} (${code.length})`,
      code.map((e) => ({ node: e.node, note: this.via(graph, e) })),
      L('Không thấy nơi nào khác gọi tới phần đã sửa.', 'Nothing else calls the changed code.'),
    );
    if (report2.inferred.length > 0) {
      this.simpleList(
        `${L('Chỉ qua liên kết suy đoán', 'Only through inferred links')} (${report2.inferred.length})`,
        report2.inferred.map((e) => ({ node: e.node, note: this.via(graph, e) })),
        '',
      );
    }
    this.fileList(report);
    this.limits();
    this.focus();
    const tint = new Map<string, string>();
    for (const e of [...report2.inferred, ...report2.certain]) tint.set(e.node.id, depthColor(e.depth));
    for (const c of changed) tint.set(c.id, c.change === 'added' ? ADDED_COLOR : CHANGED_COLOR);
    return { tint };
  }

  // ---------- phần dùng chung ----------

  private begin(title: string): void {
    clear(this.root);
    this.root.hidden = false;
    const back = el('button', { className: 'back', title: L('Đóng phân tích (Esc)', 'Close the analysis (Esc)') }, [icon('back'), el('span', { text: L('Quay lại', 'Back') })]);
    back.addEventListener('click', () => this.callbacks.onClose());
    this.root.appendChild(back);
    this.root.appendChild(el('h2', { text: title }));
    this.root.onkeydown = (ev) => {
      if (ev.key === 'Escape') {
        this.callbacks.onClose();
        ev.preventDefault();
      }
    };
  }

  private focus(): void {
    this.root.focus();
  }

  private summary(report: ImpactReport): HTMLElement {
    const c = report.counts;
    const box = el('div', { className: 'analysis-summary' }, [
      el('span', { text: L(`${c.api} API · ${c.code} nơi trong code · ${c.test} test`, `${plural(c.api, 'API')} · ${plural(c.code, 'place')} in code · ${plural(c.test, 'test')}`) }),
      el('span', { className: 'muted', text: L(' (theo liên kết chắc chắn)', ' (certain links)') }),
    ]);
    if (c.inferred > 0) box.appendChild(el('div', { className: 'muted', text: L(`+ ${c.inferred} mục chỉ tới được qua liên kết suy đoán`, `+ ${c.inferred} reachable only through inferred links`) }));
    if (c.api + c.code + c.test + c.inferred === 0) box.appendChild(el('div', { text: L('Không thấy nơi nào phụ thuộc vào đây trong code đã đọc được.', 'Nothing in the code that was read depends on this.') }));
    return box;
  }

  private impactLists(graph: CodeGraph, report: ImpactReport): void {
    const groups: [string, ImpactEntry[]][] = [
      ['API', report.certain.filter((e) => e.category === 'api')],
      [L('Nơi trong code', 'Places in code'), report.certain.filter((e) => e.category === 'code')],
      ['Test', report.certain.filter((e) => e.category === 'test')],
      [L('Dựa trên liên kết suy đoán', 'Based on inferred links'), report.inferred],
    ];
    for (const [title, entries] of groups) {
      if (entries.length === 0) continue;
      this.root.appendChild(el('h3', { text: `${title} (${entries.length})` }));
      const list = el('ul', { className: 'links' });
      for (const e of entries.slice(0, MAX_ITEMS)) {
        const b = this.nodeButton(e.node, e.node.id, L(`cách ${e.depth} bước`, `${e.depth} ${e.depth === 1 ? 'step' : 'steps'} away`));
        list.appendChild(el('li', {}, [b, el('div', { className: 'via', text: this.via(graph, e) })]));
      }
      if (entries.length > MAX_ITEMS) list.appendChild(el('li', { className: 'muted', text: L(`… và ${entries.length - MAX_ITEMS} mục khác`, `… and ${entries.length - MAX_ITEMS} more`) }));
      this.root.appendChild(list);
    }
  }

  /** "qua A → B" từ node bị ảnh hưởng tới node bị sửa. */
  private via(graph: CodeGraph, e: ImpactEntry): string {
    let middle = e.chain.slice(1, -1).map((id) => label(graph.node(id), id));
    const seed = label(graph.node(e.seed), e.seed);
    // Chuỗi dài: giữ 2 bước đầu và 1 bước cuối.
    if (middle.length > 4) middle = [...middle.slice(0, 2), L(`… ${middle.length - 3} bước …`, `… ${middle.length - 3} steps …`), ...middle.slice(-1)];
    return middle.length ? `${L('qua', 'via')} ${middle.join(' → ')} → ${seed}` : `${L('gọi thẳng', 'calls directly')} ${seed}`;
  }

  private simpleList(title: string, items: { node: CodeNode; note: string }[], empty: string): void {
    this.root.appendChild(el('h3', { text: title }));
    if (items.length === 0) {
      if (empty) this.root.appendChild(el('p', { className: 'muted', text: empty }));
      return;
    }
    const list = el('ul', { className: 'links' });
    for (const { node, note } of items.slice(0, MAX_ITEMS)) list.appendChild(el('li', {}, [this.nodeButton(node, node.id), el('div', { className: 'via', text: note })]));
    if (items.length > MAX_ITEMS) list.appendChild(el('li', { className: 'muted', text: L(`… và ${items.length - MAX_ITEMS} mục khác`, `… and ${items.length - MAX_ITEMS} more`) }));
    this.root.appendChild(list);
  }

  private fileList(report: ChangesPayload): void {
    if (report.files.length === 0) return;
    const STATUS: Record<string, string> = {
      modified: L('sửa', 'modified'),
      added: L('thêm', 'added'),
      deleted: L('xoá', 'deleted'),
      renamed: L('đổi tên', 'renamed'),
      untracked: L('mới, chưa track', 'new, untracked'),
    };
    const details = el('details', { className: 'file-list' }, [el('summary', { text: `${L('File đã đổi', 'Changed files')} (${report.files.length})` })]);
    const list = el('ul', { className: 'links' });
    for (const f of report.files) list.appendChild(el('li', { text: `${f.path}${f.oldPath ? ` (${L('từ', 'from')} ${f.oldPath})` : ''} — ${STATUS[f.status] ?? f.status}` }));
    details.appendChild(list);
    this.root.appendChild(details);
  }

  private nodeButton(node: CodeNode | undefined, id: string, badge?: string): HTMLElement {
    const b = el('button', { className: 'link', title: node ? `${node.file}:${node.startLine}` : id }, [
      el('span', { className: `dot dot-${node?.kind ?? 'file'}` }),
      el('span', { className: 'link-name', text: label(node, id) }),
      badge ? el('span', { className: 'link-kind', text: badge }) : null,
    ]);
    b.addEventListener('click', () => this.callbacks.onFly(id));
    return b;
  }

  private limits(): void {
    this.root.appendChild(el('p', { className: 'limits', text: staticLimitsNote() }));
  }

  private impactOverlay(report: ImpactReport, base: Map<string, string>): Overlay {
    const tint = new Map<string, string>();
    for (const e of [...report.inferred, ...report.certain]) tint.set(e.node.id, depthColor(e.depth));
    for (const [k, v] of base) tint.set(k, v);
    return { tint };
  }
}
