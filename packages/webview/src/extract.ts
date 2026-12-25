import { DEFAULT_EXTRACT_OPTIONS, L, plural, type CodeGraph, type ExtractAction, type ExtractOptions, type ExtractPreview } from '@codemap/core';
import { clear, el } from './dom.js';

/**
 * Hộp trích xuất: chọn phạm vi và preset, xem trước, rồi Sao chép / Lưu .md / Mở tab mới.
 * Nội dung được extension tạo (nó có nội dung file, kể cả phần chưa lưu).
 */

export interface ExtractDialogCallbacks {
  request(requestId: number, id: string, options: ExtractOptions, action: ExtractAction, routeTo?: string): void;
  onClose(): void;
}

const scopes = (): { id: ExtractOptions['scope']; label: string }[] => [
  { id: 'self', label: L('Chỉ đoạn này', 'This code only') },
  { id: 'direct', label: L('Kèm code nó gọi trực tiếp', 'With the code it calls directly') },
  { id: 'all', label: L('Kèm toàn bộ phụ thuộc trong repo', 'With every dependency in the repo') },
];

const presets = (): { id: ExtractOptions['preset']; label: string }[] => [
  { id: 'default', label: L('Mặc định', 'Default') },
  { id: 'ai', label: L('Cho AI (kèm dòng yêu cầu để trống)', 'For AI (with an empty request line)') },
  { id: 'boss', label: L('Cho sếp (tóm tắt liên kết trước, code để cuối)', 'For a reviewer (summary of links first, code last)') },
];

export class ExtractDialog {
  readonly root: HTMLElement;
  private readonly box: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly stats: HTMLElement;
  private readonly warning: HTMLElement;
  private readonly preview: HTMLElement;
  private readonly status: HTMLElement;
  private readonly callersBox: HTMLInputElement;
  private readonly schemaBox: HTMLInputElement;
  private readonly presetSelect: HTMLSelectElement;
  private readonly scopeInputs = new Map<string, HTMLInputElement>();
  private options: ExtractOptions = { ...DEFAULT_EXTRACT_OPTIONS };
  private id: string | undefined;
  private routeTo: string | undefined;
  private nextRequest = 1;
  private latestPreview = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private returnFocus: HTMLElement | null = null;

  constructor(private readonly callbacks: ExtractDialogCallbacks) {
    this.heading = el('h2', { attrs: { id: 'codemap-extract-title' } });
    const scopeGroup = el('fieldset', { className: 'extract-scope' }, [el('legend', { text: L('Phạm vi', 'Scope') })]);
    for (const s of scopes()) {
      const input = el('input', { attrs: { type: 'radio', name: 'codemap-scope', value: s.id } }) as HTMLInputElement;
      input.addEventListener('change', () => this.update({ scope: s.id }));
      this.scopeInputs.set(s.id, input);
      scopeGroup.appendChild(el('label', {}, [input, el('span', { text: s.label })]));
    }
    this.callersBox = el('input', { attrs: { type: 'checkbox' } }) as HTMLInputElement;
    this.callersBox.addEventListener('change', () => this.update({ includeCallers: this.callersBox.checked }));
    this.schemaBox = el('input', { attrs: { type: 'checkbox' } }) as HTMLInputElement;
    this.schemaBox.addEventListener('change', () => this.update({ includeSchema: this.schemaBox.checked }));
    this.presetSelect = el('select', { attrs: { 'aria-label': 'Preset' } }) as HTMLSelectElement;
    for (const p of presets()) this.presetSelect.appendChild(el('option', { text: p.label, attrs: { value: p.id } }));
    this.presetSelect.addEventListener('change', () => this.update({ preset: this.presetSelect.value as ExtractOptions['preset'] }));

    const toggles = el('div', { className: 'extract-toggles' }, [
      el('label', {}, [this.callersBox, el('span', { text: L('Danh sách nơi gọi', 'List of callers') })]),
      el('label', {}, [this.schemaBox, el('span', { text: L('Schema bảng DB liên quan', 'Schemas of related DB tables') })]),
      el('label', { className: 'extract-preset' }, [el('span', { text: 'Preset' }), this.presetSelect]),
    ]);
    this.stats = el('p', { className: 'extract-stats', attrs: { 'aria-live': 'polite' } });
    this.warning = el('div', { className: 'extract-warning', attrs: { role: 'alert' } });
    this.preview = el('pre', { className: 'extract-preview', attrs: { tabindex: '0', 'aria-label': L('Xem trước Markdown', 'Markdown preview') } });
    this.status = el('p', { className: 'extract-status', attrs: { role: 'status', 'aria-live': 'polite' } });
    const button = (text: string, action: ExtractAction | 'close', primary = false) => {
      const b = el('button', { text, className: primary ? 'primary' : '' });
      b.addEventListener('click', () => (action === 'close' ? this.close() : this.act(action)));
      return b;
    };
    const actions = el('div', { className: 'extract-actions' }, [
      button(L('Sao chép', 'Copy'), 'copy', true),
      button(L('Lưu file .md', 'Save .md file'), 'save'),
      button(L('Mở trong tab mới', 'Open in new tab'), 'open'),
      el('span', { className: 'spacer' }),
      button(L('Đóng', 'Close'), 'close'),
    ]);
    this.box = el(
      'div',
      { className: 'extract-box', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'codemap-extract-title' } },
      [this.heading, scopeGroup, toggles, this.stats, this.warning, this.preview, this.status, actions],
    );
    this.root = el('div', { className: 'extract-overlay', attrs: { hidden: '' } }, [this.box]);
    this.root.addEventListener('mousedown', (ev) => {
      if (ev.target === this.root) this.close();
    });
    this.root.addEventListener('keydown', (ev) => this.onKey(ev));
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(id: string, graph: CodeGraph | undefined, routeTo?: string): void {
    const name = (x: string) => {
      const n = graph?.node(x);
      return n ? (n.kind === 'file' ? n.file : n.qualifiedName) : x;
    };
    this.id = id;
    this.routeTo = routeTo;
    this.returnFocus = document.activeElement as HTMLElement | null;
    this.heading.textContent = routeTo ? `${L('Trích xuất đường đi', 'Extract route')}: ${name(id)} → ${name(routeTo)}` : `${L('Trích xuất', 'Extract')}: ${name(id)}`;
    this.sync();
    clear(this.warning);
    this.preview.textContent = L('Đang tạo…', 'Generating…');
    this.stats.textContent = '';
    this.status.textContent = '';
    this.root.hidden = false;
    this.scopeInputs.get(this.options.scope)?.focus();
    this.requestPreview(0);
  }

  close(): void {
    if (!this.isOpen) return;
    this.root.hidden = true;
    this.id = undefined;
    this.callbacks.onClose();
    this.returnFocus?.focus();
  }

  /** Nhận kết quả xem trước; bỏ qua kết quả cũ khi người dùng đã đổi lựa chọn. */
  showPreview(requestId: number, p: ExtractPreview): void {
    if (requestId !== this.latestPreview || p.id !== this.id) return;
    const tokens = p.estimatedTokens >= 1000 ? `${(p.estimatedTokens / 1000).toFixed(1)}k` : String(p.estimatedTokens);
    this.stats.textContent = L(
      `${p.lines} dòng code · ${p.files.length} file · khoảng ${tokens} token (ước lượng)${p.truncated ? ' · đã cắt bớt phụ thuộc' : ''}`,
      `${plural(p.lines, 'line')} of code · ${plural(p.files.length, 'file')} · about ${tokens} tokens (estimate)${p.truncated ? ' · dependencies trimmed' : ''}`,
    );
    clear(this.warning);
    if (p.secrets.length > 0) {
      this.warning.appendChild(el('strong', { text: L(`Có ${p.secrets.length} chỗ trông giống khóa bí mật:`, `${p.secrets.length} places look like secrets:`) }));
      const list = el('ul');
      for (const s of p.secrets.slice(0, 8)) list.appendChild(el('li', { text: `${s.file}:${s.line} — ${s.kind}` }));
      if (p.secrets.length > 8) list.appendChild(el('li', { text: L(`… và ${p.secrets.length - 8} chỗ khác`, `… and ${p.secrets.length - 8} more`) }));
      this.warning.appendChild(list);
    }
    if (p.missing.length > 0) this.warning.appendChild(el('p', { text: `${L('Không đọc được', 'Could not read')}: ${p.missing.join(', ')}` }));
    this.preview.textContent = p.previewTruncated ? `${p.preview}\n\n${L('… (chỉ xem trước phần đầu; Sao chép/Lưu sẽ lấy đủ)', '… (preview shows only the beginning; Copy/Save take everything)')}` : p.preview;
  }

  showDone(ok: boolean, text: string): void {
    this.status.textContent = text;
    this.status.classList.toggle('error', !ok);
  }

  private sync(): void {
    for (const [id, input] of this.scopeInputs) input.checked = id === this.options.scope;
    this.callersBox.checked = this.options.includeCallers;
    this.schemaBox.checked = this.options.includeSchema;
    this.presetSelect.value = this.options.preset;
  }

  private update(patch: Partial<ExtractOptions>): void {
    this.options = { ...this.options, ...patch };
    this.requestPreview(150);
  }

  private requestPreview(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.id) return;
      this.latestPreview = this.nextRequest++;
      this.callbacks.request(this.latestPreview, this.id, this.options, 'preview', this.routeTo);
    }, delay);
  }

  private act(action: ExtractAction): void {
    if (!this.id) return;
    this.status.textContent = L('Đang xử lý…', 'Working…');
    this.status.classList.remove('error');
    this.callbacks.request(this.nextRequest++, this.id, this.options, action, this.routeTo);
  }

  private onKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      this.close();
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (ev.key !== 'Tab') return;
    // Giữ Tab trong hộp thoại.
    const focusable = [...this.box.querySelectorAll<HTMLElement>('input, select, button, pre')].filter((e) => !e.hasAttribute('disabled'));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      last?.focus();
      ev.preventDefault();
    } else if (!ev.shiftKey && document.activeElement === last) {
      first?.focus();
      ev.preventDefault();
    }
  }
}
