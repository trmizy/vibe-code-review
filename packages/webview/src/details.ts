import { L, ROOT_ID, type CodeEdge, type CodeGraph, type CodeNode } from '@codemap/core';
import { clear, el, icon } from './dom.js';

/**
 * Bảng chi tiết của node đang chọn. Mọi mục là <button> nên dùng được bằng bàn phím:
 * Tab/Shift+Tab hoặc mũi tên lên/xuống để di chuyển, Enter để chọn, Esc để bỏ chọn.
 */

export interface DetailsCallbacks {
  onSelect(id: string): void;
  onOpen(id: string): void;
  onExtract(id: string): void;
  onImpact(id: string): void;
  onRouteFrom(id: string): void;
  onRouteTo(id: string): void;
  onCancelRoute(): void;
  onClear(): void;
  /** Ô sẽ quay về khi bấm "Quay lại" (undefined nếu chưa đi đâu). */
  backTarget(): CodeNode | undefined;
  onBack(): void;
}

const kindLabel = (kind: string): string =>
  ({
    folder: L('Thư mục', 'Folder'),
    file: 'File',
    class: 'Class',
    function: L('Hàm', 'Function'),
    method: 'Method',
    route: 'API',
    table: L('Bảng DB', 'DB table'),
  })[kind] ?? kind;

const edgeLabel = (kind: string): string =>
  ({
    calls: L('gọi', 'calls'),
    handles: L('xử lý', 'handles'),
    uses: L('dùng', 'uses'),
    tests: 'test',
    reads: L('đọc', 'reads'),
    writes: L('ghi', 'writes'),
    imports: 'import',
  })[kind] ?? kind;

export class DetailsPanel {
  readonly root: HTMLElement;
  /** Điểm đầu khi đang chỉ đường. */
  routeStart: CodeNode | undefined;

  constructor(private readonly callbacks: DetailsCallbacks) {
    this.root = el('aside', { className: 'details', attrs: { 'aria-label': L('Chi tiết', 'Details'), tabindex: '-1' } });
    this.root.addEventListener('keydown', (ev) => this.onKey(ev));
    this.show(undefined, undefined);
  }

  show(node: CodeNode | undefined, graph: CodeGraph | undefined): void {
    clear(this.root);
    const backTo = this.callbacks.backTarget();
    if (backTo) {
      const name = backTo.kind === 'file' || backTo.kind === 'folder' ? backTo.name : backTo.qualifiedName;
      const back = el('button', { className: 'back history-back', title: L('Quay lại ô vừa xem (Backspace hoặc Alt+←)', 'Back to the previous box (Backspace or Alt+←)') }, [
        icon('back'),
        el('span', { className: 'history-back-label', text: L(`Quay lại ${name}`, `Back to ${name}`) }),
      ]);
      back.addEventListener('click', () => this.callbacks.onBack());
      this.root.appendChild(back);
    }
    if (this.routeStart) {
      const cancel = el('button', { text: L('Huỷ', 'Cancel') });
      cancel.addEventListener('click', () => this.callbacks.onCancelRoute());
      this.root.appendChild(
        el('div', { className: 'route-banner' }, [
          el('span', {
            text: L(
              `Chỉ đường từ ${this.routeStart.qualifiedName}: chọn điểm cuối trên bản đồ rồi bấm "Chỉ đường tới đây".`,
              `Route from ${this.routeStart.qualifiedName}: pick the end point on the map, then press "Route to here".`,
            ),
          }),
          cancel,
        ]),
      );
    }
    if (!node || !graph) {
      this.root.appendChild(
        el('p', {
          className: 'muted hint',
          text: L(
            'Bấm vào một ô trên bản đồ để xem chi tiết. Bấm đúp vào thư mục hoặc file để zoom vào, vào hàm để mở code.',
            'Click a box on the map to see its details. Double-click a folder or file to zoom in, a function to open its code.',
          ),
        }),
      );
      this.root.appendChild(this.legend());
      return;
    }
    const crumbs = this.breadcrumb(node, graph);
    if (crumbs) this.root.appendChild(crumbs);
    const header = el('div', { className: 'details-header' }, [
      el('span', { className: `badge badge-${node.kind}`, text: kindLabel(node.kind) }),
      el('h2', { text: node.qualifiedName }),
    ]);
    this.root.appendChild(header);
    const where = node.kind === 'folder' ? node.file : `${node.file}${node.startLine ? `:${node.startLine}-${node.endLine}` : ''}`;
    this.root.appendChild(el('p', { className: 'location', text: where }));
    const actions: HTMLElement[] = [];
    if (node.kind !== 'folder') {
      const open = el('button', { className: 'primary', text: L('Mở code', 'Open code'), title: L('Mở trong editor (Enter)', 'Open in the editor (Enter)') });
      open.addEventListener('click', () => this.callbacks.onOpen(node.id));
      const extract = el('button', { text: L('Trích xuất', 'Extract'), title: L('Tạo Markdown gồm code và liên kết (phím E)', 'Create Markdown with the code and its links (E key)') });
      extract.addEventListener('click', () => this.callbacks.onExtract(node.id));
      actions.push(open, extract);
    }
    const impact = el('button', { text: L('Sửa thì ảnh hưởng gì', 'Impact of a change'), title: L('Mọi nơi phụ thuộc vào mục này (phím I)', 'Everything that depends on this (I key)') });
    impact.addEventListener('click', () => this.callbacks.onImpact(node.id));
    const route =
      this.routeStart && this.routeStart.id !== node.id
        ? el('button', { className: 'primary', text: L('Chỉ đường tới đây', 'Route to here') })
        : el('button', { text: L('Chỉ đường từ đây', 'Route from here'), title: L('Chọn điểm đầu, sau đó chọn điểm cuối', 'Pick the start point, then the end point') });
    route.addEventListener('click', () => (this.routeStart && this.routeStart.id !== node.id ? this.callbacks.onRouteTo(node.id) : this.callbacks.onRouteFrom(node.id)));
    actions.push(impact, route);
    this.root.appendChild(el('div', { className: 'details-actions' }, actions));
    if (node.doc) this.root.appendChild(el('pre', { className: 'doc', text: node.doc }));
    if (node.isTest) this.root.appendChild(el('p', { className: 'muted', text: L('Code test', 'Test code') }));

    if (node.kind === 'folder' || node.kind === 'file' || node.kind === 'class') {
      const kids = graph.descendants(node.id);
      const count = (k: string) => kids.filter((n) => n.kind === k).length;
      const parts = [
        [L('file', 'files'), count('file')],
        [L('hàm', 'functions'), count('function') + count('method')],
        ['API', count('route')],
        [L('class', 'classes'), count('class')],
      ].filter(([, n]) => (n as number) > 0);
      if (parts.length) this.root.appendChild(el('p', { className: 'muted', text: parts.map(([k, n]) => `${n} ${k}`).join(' · ') }));
    }

    const incoming = graph.incomingOf(node.id).filter((e) => e.kind !== 'imports');
    const outgoing = graph.outgoingOf(node.id).filter((e) => e.kind !== 'imports');
    const isTable = (id: string) => graph.node(id)?.kind === 'table';
    this.section(L('Được gọi bởi', 'Called by'), incoming.filter((e) => e.kind !== 'tests' && e.kind !== 'reads' && e.kind !== 'writes'), (e) => e.from, graph);
    this.section(L('Gọi tới', 'Calls'), outgoing.filter((e) => e.kind !== 'reads' && e.kind !== 'writes' && !isTable(e.to)), (e) => e.to, graph);
    this.section(
      L('Bảng DB', 'DB tables'),
      node.kind === 'table' ? incoming.filter((e) => e.kind === 'reads' || e.kind === 'writes') : outgoing.filter((e) => isTable(e.to)),
      (e) => (node.kind === 'table' ? e.from : e.to),
      graph,
    );
    this.section('Test', incoming.filter((e) => e.kind === 'tests'), (e) => e.from, graph);
    if (node.kind === 'file') {
      this.section('Import', graph.outgoingOf(node.id).filter((e) => e.kind === 'imports'), (e) => e.to, graph);
      this.section(L('Được import bởi', 'Imported by'), graph.incomingOf(node.id).filter((e) => e.kind === 'imports'), (e) => e.from, graph);
    }
  }

  /** Đường dẫn từ thư mục trên cùng tới node; mỗi cấp cha là một nút để nhảy lên. */
  private breadcrumb(node: CodeNode, graph: CodeGraph): HTMLElement | undefined {
    const chain: CodeNode[] = [];
    let parentId = node.parentId;
    while (parentId && parentId !== ROOT_ID && chain.length < 32) {
      const parent = graph.node(parentId);
      if (!parent) break;
      chain.unshift(parent);
      parentId = parent.parentId;
    }
    if (chain.length === 0) return undefined;
    const list = el('ol', { className: 'crumbs' });
    for (const c of chain) {
      const b = el('button', { className: 'crumb', text: c.kind === 'file' || c.kind === 'folder' ? c.name : c.qualifiedName, title: L(`Lên ${c.file}`, `Go up to ${c.file}`) });
      b.addEventListener('click', () => this.callbacks.onSelect(c.id));
      list.appendChild(el('li', {}, [b]));
    }
    return el('nav', { className: 'crumbs-nav', attrs: { 'aria-label': L('Vị trí', 'Location') } }, [list]);
  }

  private section(title: string, edges: readonly CodeEdge[], other: (e: CodeEdge) => string, graph: CodeGraph): void {
    if (edges.length === 0) return;
    const list = el('ul', { className: 'links' });
    for (const e of edges) {
      const target = graph.node(other(e));
      if (!target) continue;
      const btn = el('button', { className: 'link', title: `${target.file}:${target.startLine} (${L('bằng chứng', 'evidence')} ${e.evidence.file}:${e.evidence.line})` }, [
        el('span', { className: `dot dot-${target.kind}` }),
        el('span', { className: 'link-name', text: target.qualifiedName }),
        el('span', { className: 'link-kind', text: edgeLabel(e.kind) }),
        e.confidence === 'inferred' ? el('span', { className: 'inferred', text: L('suy đoán', 'inferred'), title: L('Liên kết suy đoán theo tên', 'Link inferred from names') }) : null,
      ]);
      btn.addEventListener('click', () => this.callbacks.onSelect(target.id));
      btn.addEventListener('dblclick', () => this.callbacks.onOpen(target.id));
      list.appendChild(el('li', {}, [btn]));
    }
    this.root.appendChild(el('h3', { text: `${title} (${edges.length})` }));
    this.root.appendChild(list);
  }

  private legend(): HTMLElement {
    const item = (cls: string, text: string) => el('li', {}, [el('span', { className: `dot dot-${cls}` }), el('span', { text })]);
    return el('ul', { className: 'legend' }, [
      item('function', L('Hàm, method', 'Functions, methods')),
      item('route', 'API'),
      item('table', L('Bảng DB', 'DB tables')),
      item('file', L('File, thư mục', 'Files, folders')),
      el('li', { className: 'muted', text: L('Nét đứt: liên kết suy đoán', 'Dashed: inferred link') }),
      el('li', { className: 'muted', text: L('Lăn chuột để zoom, kéo để di chuyển. Phím: + - zoom, mũi tên di chuyển, 0 xem toàn bộ', 'Scroll to zoom, drag to pan. Keys: + - zoom, arrows pan, 0 fits everything') }),
    ]);
  }

  private onKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      this.callbacks.onClear();
      ev.preventDefault();
      return;
    }
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    const buttons = [...this.root.querySelectorAll('button')];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = buttons[ev.key === 'ArrowDown' ? Math.min(buttons.length - 1, i + 1) : Math.max(0, i - 1)];
    next?.focus();
    ev.preventDefault();
  }

  focus(): void {
    const first = this.root.querySelector('button');
    (first ?? this.root).focus();
  }
}
