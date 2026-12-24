import type { CodeEdge, CodeGraph, CodeNode } from '@codemap/core';
import { clear, el } from './dom.js';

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
}

const KIND_LABEL: Record<string, string> = {
  folder: 'Thư mục',
  file: 'File',
  class: 'Class',
  function: 'Hàm',
  method: 'Method',
  route: 'API',
  table: 'Bảng DB',
};

const EDGE_LABEL: Record<string, string> = {
  calls: 'gọi',
  handles: 'xử lý',
  uses: 'dùng',
  tests: 'test',
  reads: 'đọc',
  writes: 'ghi',
  imports: 'import',
};

export class DetailsPanel {
  readonly root: HTMLElement;
  /** Điểm đầu khi đang chỉ đường. */
  routeStart: CodeNode | undefined;

  constructor(private readonly callbacks: DetailsCallbacks) {
    this.root = el('aside', { className: 'details', attrs: { 'aria-label': 'Chi tiết', tabindex: '-1' } });
    this.root.addEventListener('keydown', (ev) => this.onKey(ev));
    this.show(undefined, undefined);
  }

  show(node: CodeNode | undefined, graph: CodeGraph | undefined): void {
    clear(this.root);
    if (this.routeStart) {
      const cancel = el('button', { text: 'Huỷ' });
      cancel.addEventListener('click', () => this.callbacks.onCancelRoute());
      this.root.appendChild(
        el('div', { className: 'route-banner' }, [
          el('span', { text: `Chỉ đường từ ${this.routeStart.qualifiedName}: chọn điểm cuối trên bản đồ rồi bấm "Chỉ đường tới đây".` }),
          cancel,
        ]),
      );
    }
    if (!node || !graph) {
      this.root.appendChild(el('p', { className: 'muted', text: 'Bấm vào một ô trên bản đồ để xem chi tiết. Bấm đúp để mở code.' }));
      this.root.appendChild(this.legend());
      return;
    }
    const header = el('div', { className: 'details-header' }, [
      el('span', { className: `badge badge-${node.kind}`, text: KIND_LABEL[node.kind] ?? node.kind }),
      el('h2', { text: node.qualifiedName }),
    ]);
    this.root.appendChild(header);
    const where = node.kind === 'folder' ? node.file : `${node.file}${node.startLine ? `:${node.startLine}-${node.endLine}` : ''}`;
    this.root.appendChild(el('p', { className: 'location', text: where }));
    if (node.kind !== 'folder') {
      const open = el('button', { className: 'primary', text: 'Mở code' });
      open.addEventListener('click', () => this.callbacks.onOpen(node.id));
      const extract = el('button', { text: 'Trích xuất', title: 'Tạo Markdown gồm code và liên kết (phím E)' });
      extract.addEventListener('click', () => this.callbacks.onExtract(node.id));
      this.root.appendChild(el('div', { className: 'details-actions' }, [open, extract]));
    }
    const impact = el('button', { text: 'Sửa thì ảnh hưởng gì', title: 'Mọi nơi phụ thuộc vào mục này (phím I)' });
    impact.addEventListener('click', () => this.callbacks.onImpact(node.id));
    const route =
      this.routeStart && this.routeStart.id !== node.id
        ? el('button', { className: 'primary', text: 'Chỉ đường tới đây' })
        : el('button', { text: 'Chỉ đường từ đây', title: 'Chọn điểm đầu, sau đó chọn điểm cuối' });
    route.addEventListener('click', () => (this.routeStart && this.routeStart.id !== node.id ? this.callbacks.onRouteTo(node.id) : this.callbacks.onRouteFrom(node.id)));
    this.root.appendChild(el('div', { className: 'details-actions' }, [impact, route]));
    if (node.doc) this.root.appendChild(el('pre', { className: 'doc', text: node.doc }));
    if (node.isTest) this.root.appendChild(el('p', { className: 'muted', text: 'Code test' }));

    if (node.kind === 'folder' || node.kind === 'file' || node.kind === 'class') {
      const kids = graph.descendants(node.id);
      const count = (k: string) => kids.filter((n) => n.kind === k).length;
      const parts = [
        ['file', count('file')],
        ['hàm', count('function') + count('method')],
        ['API', count('route')],
        ['class', count('class')],
      ].filter(([, n]) => (n as number) > 0);
      if (parts.length) this.root.appendChild(el('p', { className: 'muted', text: parts.map(([k, n]) => `${n} ${k}`).join(' · ') }));
    }

    const incoming = graph.incomingOf(node.id).filter((e) => e.kind !== 'imports');
    const outgoing = graph.outgoingOf(node.id).filter((e) => e.kind !== 'imports');
    const isTable = (id: string) => graph.node(id)?.kind === 'table';
    this.section('Được gọi bởi', incoming.filter((e) => e.kind !== 'tests' && e.kind !== 'reads' && e.kind !== 'writes'), (e) => e.from, graph);
    this.section('Gọi tới', outgoing.filter((e) => e.kind !== 'reads' && e.kind !== 'writes' && !isTable(e.to)), (e) => e.to, graph);
    this.section(
      'Bảng DB',
      node.kind === 'table' ? incoming.filter((e) => e.kind === 'reads' || e.kind === 'writes') : outgoing.filter((e) => isTable(e.to)),
      (e) => (node.kind === 'table' ? e.from : e.to),
      graph,
    );
    this.section('Test', incoming.filter((e) => e.kind === 'tests'), (e) => e.from, graph);
    if (node.kind === 'file') {
      this.section('Import', graph.outgoingOf(node.id).filter((e) => e.kind === 'imports'), (e) => e.to, graph);
      this.section('Được import bởi', graph.incomingOf(node.id).filter((e) => e.kind === 'imports'), (e) => e.from, graph);
    }
  }

  private section(title: string, edges: readonly CodeEdge[], other: (e: CodeEdge) => string, graph: CodeGraph): void {
    if (edges.length === 0) return;
    const list = el('ul', { className: 'links' });
    for (const e of edges) {
      const target = graph.node(other(e));
      if (!target) continue;
      const btn = el('button', { className: 'link', title: `${target.file}:${target.startLine} (bằng chứng ${e.evidence.file}:${e.evidence.line})` }, [
        el('span', { className: `dot dot-${target.kind}` }),
        el('span', { className: 'link-name', text: target.qualifiedName }),
        el('span', { className: 'link-kind', text: EDGE_LABEL[e.kind] ?? e.kind }),
        e.confidence === 'inferred' ? el('span', { className: 'inferred', text: 'suy đoán', title: 'Liên kết suy đoán theo tên' }) : null,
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
      item('function', 'Hàm, method'),
      item('route', 'API'),
      item('table', 'Bảng DB'),
      item('file', 'File, thư mục'),
      el('li', { className: 'muted', text: 'Nét đứt: liên kết suy đoán' }),
      el('li', { className: 'muted', text: 'Phím: + - zoom, mũi tên di chuyển, 0 xem toàn bộ' }),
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
