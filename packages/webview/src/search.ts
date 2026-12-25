import { L, type CodeGraph, type SearchFilter, type SearchIndex, type SearchResult } from '@codemap/core';
import { clear, el } from './dom.js';

/**
 * Ô tìm kiếm nổi trên bản đồ.
 * Mũi tên lên/xuống để chọn, Enter để bay tới, Esc để xoá (Esc lần nữa để về bản đồ).
 */

export interface SearchCallbacks {
  onPick(id: string): void;
  onExtract(id: string): void;
  onEscape(): void;
}

const filters = (): { id: SearchFilter; label: string; title: string }[] => [
  { id: 'all', label: L('Tất cả', 'All'), title: L('Mọi loại', 'Every kind') },
  { id: 'api', label: 'API', title: L('Chỉ API (route)', 'APIs (routes) only') },
  { id: 'table', label: L('Bảng DB', 'DB tables'), title: L('Chỉ bảng cơ sở dữ liệu', 'Database tables only') },
  { id: 'function', label: L('Hàm', 'Functions'), title: L('Hàm, method, class', 'Functions, methods, classes') },
  { id: 'popular', label: L('Dùng nhiều nhất', 'Most used'), title: L('Xếp theo số nơi dùng', 'Sorted by number of uses') },
];

const matchLabel = (match: string): string =>
  ({
    path: L('đường dẫn', 'path'),
    doc: L('mô tả', 'docs'),
    code: L('trong code', 'in code'),
  })[match] ?? L('tên', 'name');

const kindLabel = (kind: string): string =>
  ({
    folder: L('thư mục', 'folder'),
    file: 'file',
    class: 'class',
    function: L('hàm', 'function'),
    method: 'method',
    route: 'API',
    table: L('bảng', 'table'),
  })[kind] ?? kind;

export class SearchBox {
  readonly root: HTMLElement;
  readonly input: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly chips = new Map<SearchFilter, HTMLButtonElement>();
  private filter: SearchFilter = 'all';
  private results: SearchResult[] = [];
  private active = 0;
  private index: SearchIndex | undefined;
  private graph: CodeGraph | undefined;
  private pending = 0;
  /** Sau khi chọn một kết quả thì thu danh sách lại để thấy bản đồ; gõ tiếp hoặc mũi tên thì mở lại. */
  private collapsed = false;
  /** Thời gian tìm lần gần nhất (ms), để đo. */
  lastMs = 0;

  constructor(private readonly callbacks: SearchCallbacks) {
    this.input = el('input', {
      className: 'search-input',
      attrs: {
        type: 'search',
        placeholder: L('Tìm hàm, API, bảng… (gõ tiếng Việt được)', 'Search functions, APIs, tables… (English or Vietnamese)'),
        'aria-label': L('Tìm trên bản đồ', 'Search the map'),
        role: 'combobox',
        'aria-expanded': 'false',
        'aria-controls': 'codemap-search-results',
        'aria-autocomplete': 'list',
        spellcheck: 'false',
        autocomplete: 'off',
      },
    }) as HTMLInputElement;
    const chipRow = el('div', { className: 'search-filters', attrs: { role: 'toolbar', 'aria-label': L('Bộ lọc', 'Filters') } });
    for (const f of filters()) {
      const chip = el('button', { className: 'chip', text: f.label, title: f.title, attrs: { 'aria-pressed': String(f.id === this.filter), tabindex: '-1' } }) as HTMLButtonElement;
      chip.addEventListener('mousedown', (ev) => ev.preventDefault()); // giữ con trỏ trong ô tìm
      chip.addEventListener('click', () => this.setFilter(f.id));
      this.chips.set(f.id, chip);
      chipRow.appendChild(chip);
    }
    this.summary = el('div', { className: 'search-summary muted', attrs: { 'aria-live': 'polite' } });
    this.list = el('ul', { className: 'search-results', attrs: { id: 'codemap-search-results', role: 'listbox', 'aria-label': L('Kết quả tìm', 'Search results') } });
    this.root = el('div', { className: 'search' }, [this.input, chipRow, this.summary, this.list]);

    this.input.addEventListener('input', () => {
      this.collapsed = false;
      this.schedule();
    });
    this.input.addEventListener('keydown', (ev) => this.onKey(ev));
    this.input.addEventListener('focus', () => this.render());
    this.root.addEventListener('focusout', (ev) => {
      if (!this.root.contains(ev.relatedTarget as Node | null)) this.root.classList.remove('open');
    });
    this.render();
  }

  setIndex(index: SearchIndex, graph: CodeGraph): void {
    this.index = index;
    this.graph = graph;
    if (this.input.value.trim() || this.filter !== 'all') this.run();
  }

  focus(): void {
    this.input.focus();
    this.input.select();
  }

  setFilter(filter: SearchFilter): void {
    this.filter = filter;
    this.collapsed = false;
    for (const [id, chip] of this.chips) chip.setAttribute('aria-pressed', String(id === filter));
    this.run();
    this.input.focus();
  }

  private schedule(): void {
    // Gộp các phím gõ liên tiếp trong cùng một khung hình.
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = 0;
      this.run();
    });
  }

  private run(): void {
    if (!this.index) {
      this.results = [];
      this.render();
      return;
    }
    const t0 = performance.now();
    this.results = this.index.search(this.input.value, { filter: this.filter, limit: 50 });
    this.lastMs = performance.now() - t0;
    this.active = 0;
    this.render();
  }

  private render(): void {
    clear(this.list);
    const query = this.input.value.trim();
    const open = !this.collapsed && document.activeElement === this.input && (query !== '' || this.filter !== 'all');
    this.root.classList.toggle('open', open);
    this.input.setAttribute('aria-expanded', String(open && this.results.length > 0));
    if (!query && this.filter === 'all') {
      this.summary.textContent = '';
      return;
    }
    if (!this.index) {
      this.summary.textContent = L('Đang quét, chờ một chút…', 'Scanning, one moment…');
      return;
    }
    this.summary.textContent =
      this.results.length === 0
        ? L(`Không tìm thấy "${query}".`, `Nothing found for "${query}".`)
        : `${this.results.length === 50 ? '50+' : this.results.length} ${L('kết quả', 'results')}`;
    this.results.forEach((r, i) => {
      const handler = r.handlerId ? this.graph?.node(r.handlerId) : undefined;
      const item = el(
        'li',
        {
          className: 'search-item',
          attrs: { role: 'option', id: `codemap-result-${i}`, 'aria-selected': String(i === this.active) },
        },
        [
          el('span', { className: `dot dot-${r.node.kind}` }),
          el('span', { className: 'search-main' }, [
            el('span', { className: 'search-name', text: r.node.kind === 'file' || r.node.kind === 'folder' ? r.node.name : r.node.qualifiedName }),
            handler ? el('span', { className: 'search-handler', text: ` → ${handler.qualifiedName}` }) : null,
            el('span', { className: 'search-where', text: `${r.node.file}${r.node.startLine ? `:${r.node.startLine}` : ''}` }),
          ]),
          el('span', { className: 'search-meta' }, [
            el('span', { text: kindLabel(r.node.kind) }),
            r.match === 'exact' || r.match === 'prefix' || r.match === 'contains' ? null : el('span', { text: ` · ${matchLabel(r.match)}` }),
            r.node.isTest ? el('span', { className: 'test-badge', text: ' · test' }) : null,
            this.filter === 'popular' ? el('span', { text: ` · ${r.usage} ${L('nơi dùng', 'uses')}` }) : null,
          ]),
        ],
      );
      const extractButton = el('button', { className: 'search-extract', text: L('Trích xuất', 'Extract'), title: L('Trích xuất (Ctrl+E)', 'Extract (Ctrl+E)'), attrs: { tabindex: '-1' } });
      extractButton.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.callbacks.onExtract(r.id);
      });
      item.appendChild(extractButton);
      item.addEventListener('mousedown', (ev) => ev.preventDefault());
      item.addEventListener('click', () => this.pick(i));
      this.list.appendChild(item);
    });
    this.input.setAttribute('aria-activedescendant', this.results.length ? `codemap-result-${this.active}` : '');
  }

  private move(delta: number): void {
    if (this.results.length === 0) return;
    this.active = (this.active + delta + this.results.length) % this.results.length;
    for (const [i, item] of [...this.list.children].entries()) item.setAttribute('aria-selected', String(i === this.active));
    this.list.children[this.active]?.scrollIntoView({ block: 'nearest' });
    this.input.setAttribute('aria-activedescendant', `codemap-result-${this.active}`);
  }

  private pick(i: number): void {
    const r = this.results[i];
    if (!r) return;
    this.active = i;
    this.collapsed = true;
    this.callbacks.onPick(r.id);
    this.render();
  }

  private onKey(ev: KeyboardEvent): void {
    switch (ev.key) {
      case 'ArrowDown':
        if (this.collapsed) {
          this.collapsed = false;
          this.render();
          break;
        }
        this.move(1);
        break;
      case 'ArrowUp':
        this.move(-1);
        break;
      case 'Enter':
        this.pick(this.active);
        break;
      case 'e':
      case 'E':
        if (!(ev.ctrlKey || ev.metaKey)) return;
        if (this.results[this.active]) this.callbacks.onExtract(this.results[this.active]?.id ?? '');
        break;
      case 'Escape':
        if (this.input.value || this.filter !== 'all') {
          this.input.value = '';
          this.setFilter('all');
        } else {
          this.callbacks.onEscape();
        }
        break;
      default:
        return;
    }
    ev.preventDefault();
  }
}
