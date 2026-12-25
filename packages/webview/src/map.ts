import { L, ROOT_ID, TABLES_ID, type CodeEdge, type CodeGraph, type CodeNode, type LayoutRect, type MapLayout } from '@codemap/core';
import { readTheme, withAlpha, type Theme } from './theme.js';

/**
 * Bản đồ vẽ bằng Canvas 2D.
 * - Camera: screen = world * scale + offset. Lăn chuột zoom tại con trỏ, kéo để di chuyển.
 * - Chỉ vẽ ô nằm trong khung nhìn; chỉ đi vào con khi ô cha đủ lớn trên màn hình (xa: thư mục, gần: file, gần nữa: hàm).
 * - Chữ được cắt để không tràn ô; nhãn nằm trong dải đầu của ô nên không đè nhau.
 */

/** Ô cha phải có diện tích tối thiểu (px²) trên màn hình mới vẽ con. */
const CHILD_MIN_AREA = 2600;
const MIN_DRAW = 1.5;
/** Ô nhỏ hơn mức này (px) vẫn được vẽ nhưng không nhận cú bấm: bấm vào đó là chọn ô cha, đúng thứ nhìn thấy được. */
const HIT_MIN = 8;
/** Lề chừa khi canh khung (px): trên cho ô tìm kiếm, phải cho cụm nút zoom, để chúng không che ô đang xem. */
const INSET_TOP = 56;
const INSET_RIGHT = 60;
const HEADER = 0.14;

export interface MapCallbacks {
  onSelect(id: string | undefined): void;
  onOpen(id: string): void;
}

interface Camera {
  scale: number;
  x: number;
  y: number;
}

export interface FrameStats {
  drawn: number;
  ms: number;
}

export class MapView {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private layout: MapLayout | undefined;
  private graph: CodeGraph | undefined;
  private camera: Camera = { scale: 1, x: 0, y: 0 };
  private theme: Theme = readTheme();
  private selected: string | undefined;
  private hovered: string | undefined;
  private highlight = new Set<string>();
  /** Lớp phủ cho ảnh hưởng / vừa sửa / chỉ đường: màu theo id và các chặng đường đi. */
  private overlay: { tint: Map<string, string>; path: readonly CodeEdge[] } | undefined;
  private dirty = true;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private animation: number | undefined;
  private drag: { x: number; y: number; cx: number; cy: number; moved: boolean } | undefined;
  lastFrame: FrameStats = { drawn: 0, ms: 0 };

  constructor(
    private readonly host: HTMLElement,
    private readonly callbacks: MapCallbacks,
  ) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'map-canvas';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', L('Bản đồ code. Dùng bảng chi tiết bên phải để thao tác bằng bàn phím.', 'Code map. Use the details panel on the right to work with the keyboard.'));
    host.appendChild(this.canvas);
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D không khả dụng');
    this.ctx = ctx;
    new ResizeObserver(() => this.resize()).observe(host);
    new MutationObserver(() => {
      this.theme = readTheme();
      this.invalidate();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    this.bindEvents();
    this.resize();
    const loop = (): void => {
      if (this.dirty) this.render();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  setData(layout: MapLayout, graph: CodeGraph, keepCamera: boolean): void {
    const first = !this.layout;
    this.layout = layout;
    this.graph = graph;
    if (this.selected && !layout.byId.has(this.selected)) this.select(undefined);
    if (first || !keepCamera) this.fit(false);
    this.invalidate();
  }

  invalidate(): void {
    this.dirty = true;
  }

  // ---------- camera ----------

  private resize(): void {
    const rect = this.host.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.invalidate();
  }

  /** Xem toàn bộ bản đồ. */
  fit(animate = true): void {
    if (!this.layout) return;
    this.flyToRect({ x: 0, y: 0, w: this.layout.width, h: this.layout.height }, 0.97, animate);
  }

  /** Bay tới một node (chọn nó). */
  flyTo(id: string): void {
    const r = this.layout?.byId.get(id);
    if (!r) return;
    this.select(id);
    // Thư mục, file, class: vừa khung nhìn để thấy hết bên trong.
    if (r.children.length > 0) {
      this.flyToRect(r, 0.92, true);
      return;
    }
    // Ô nhỏ: zoom để nó chiếm khoảng 1/3 khung nhìn; vẫn giữ ngữ cảnh xung quanh.
    const pad = Math.max(r.w, r.h) * 1.2;
    this.flyToRect({ x: r.x - pad, y: r.y - pad, w: r.w + 2 * pad, h: r.h + 2 * pad }, 1, true);
  }

  /** Zoom vào (factor > 1) hoặc ra quanh tâm khung nhìn, có chuyển động ngắn. */
  zoomBy(factor: number): void {
    const { scale, x, y } = this.camera;
    const next = Math.min(Math.max(scale * factor, 0.05), 4000);
    const w = this.width / next;
    const h = this.height / next;
    const cx = (this.width / 2 - x) / scale;
    const cy = (this.height / 2 - y) / scale;
    this.flyToRect({ x: cx - w / 2, y: cy - h / 2, w, h }, 1, true, 180, false);
  }

  /** Ô cha của một node trên bản đồ (undefined nếu đã ở cấp trên cùng). */
  parentOf(id: string): string | undefined {
    const parent = this.graph?.node(id)?.parentId;
    return parent && parent !== ROOT_ID && this.layout?.byId.has(parent) ? parent : undefined;
  }

  /** Lên một cấp: chọn và xem ô cha; không có ô cha thì xem toàn bộ. */
  up(): void {
    const parent = this.selected ? this.parentOf(this.selected) : undefined;
    if (parent) this.flyTo(parent);
    else this.fit();
  }

  private flyToRect(r: { x: number; y: number; w: number; h: number }, fill: number, animate: boolean, duration = 320, insets = true): void {
    // Khung nhìn còn lại sau khi chừa lề (khung quá nhỏ thì bỏ lề).
    const top = insets && this.height > INSET_TOP * 3 ? INSET_TOP : 0;
    const right = insets && this.width > INSET_RIGHT * 4 ? INSET_RIGHT : 0;
    const viewW = this.width - right;
    const viewH = this.height - top;
    const scale = Math.min(viewW / r.w, viewH / r.h) * fill;
    const target: Camera = {
      scale,
      x: viewW / 2 - (r.x + r.w / 2) * scale,
      y: top + viewH / 2 - (r.y + r.h / 2) * scale,
    };
    if (this.animation !== undefined) cancelAnimationFrame(this.animation);
    if (!animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.camera = target;
      this.invalidate();
      return;
    }
    const from = { ...this.camera };
    const start = performance.now();
    const step = (now: number): void => {
      const t = Math.min(1, (now - start) / duration);
      const e = 1 - Math.pow(1 - t, 3);
      // Nội suy theo log của scale để zoom đều.
      const scaleNow = Math.exp(Math.log(from.scale) + (Math.log(target.scale) - Math.log(from.scale)) * e);
      const cxFrom = (this.width / 2 - from.x) / from.scale;
      const cyFrom = (this.height / 2 - from.y) / from.scale;
      const cxTo = (this.width / 2 - target.x) / target.scale;
      const cyTo = (this.height / 2 - target.y) / target.scale;
      const cx = cxFrom + (cxTo - cxFrom) * e;
      const cy = cyFrom + (cyTo - cyFrom) * e;
      this.camera = { scale: scaleNow, x: this.width / 2 - cx * scaleNow, y: this.height / 2 - cy * scaleNow };
      this.invalidate();
      if (t < 1) this.animation = requestAnimationFrame(step);
      else this.animation = undefined;
    };
    this.animation = requestAnimationFrame(step);
  }

  private zoomAt(sx: number, sy: number, factor: number): void {
    const { scale, x, y } = this.camera;
    const next = Math.min(Math.max(scale * factor, 0.05), 4000);
    const wx = (sx - x) / scale;
    const wy = (sy - y) / scale;
    this.camera = { scale: next, x: sx - wx * next, y: sy - wy * next };
    this.invalidate();
  }

  // ---------- chọn ----------

  select(id: string | undefined): void {
    if (id === this.selected) return;
    this.selected = id;
    this.highlight = new Set();
    if (id && this.graph) {
      for (const e of this.graph.incomingOf(id)) if (e.kind !== 'imports') this.highlight.add(e.from);
      for (const e of this.graph.outgoingOf(id)) if (e.kind !== 'imports') this.highlight.add(e.to);
    }
    this.callbacks.onSelect(id);
    this.invalidate();
  }

  /** Đặt lớp phủ (undefined để bỏ). Ô không có màu sẽ mờ đi để nổi phần liên quan. */
  setOverlay(overlay: { tint: Map<string, string>; path?: readonly CodeEdge[] } | undefined): void {
    this.overlay = overlay ? { tint: overlay.tint, path: overlay.path ?? [] } : undefined;
    this.invalidate();
  }

  get selection(): string | undefined {
    return this.selected;
  }

  // ---------- sự kiện ----------

  private bindEvents(): void {
    const c = this.canvas;
    c.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const rect = c.getBoundingClientRect();
        const delta = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaY;
        this.zoomAt(ev.clientX - rect.left, ev.clientY - rect.top, Math.exp(-delta * 0.0015));
      },
      { passive: false },
    );
    c.addEventListener('pointerdown', (ev) => {
      c.setPointerCapture(ev.pointerId);
      this.drag = { x: ev.clientX, y: ev.clientY, cx: this.camera.x, cy: this.camera.y, moved: false };
    });
    c.addEventListener('pointermove', (ev) => {
      const rect = c.getBoundingClientRect();
      if (this.drag) {
        const dx = ev.clientX - this.drag.x;
        const dy = ev.clientY - this.drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 4) this.drag.moved = true;
        if (this.drag.moved) {
          c.style.cursor = 'grabbing';
          this.camera = { ...this.camera, x: this.drag.cx + dx, y: this.drag.cy + dy };
          this.invalidate();
        }
        return;
      }
      const hit = this.hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      c.style.cursor = hit ? 'pointer' : 'default';
      if (hit !== this.hovered) {
        this.hovered = hit;
        const node = hit ? this.graph?.node(hit) : undefined;
        c.title = node ? `${node.qualifiedName}\n${node.file}${node.startLine ? `:${node.startLine}` : ''}` : '';
        this.invalidate();
      }
    });
    c.addEventListener('pointerup', (ev) => {
      const drag = this.drag;
      this.drag = undefined;
      const rect = c.getBoundingClientRect();
      const hit = this.hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      c.style.cursor = hit ? 'pointer' : 'default';
      if (drag && !drag.moved) this.select(hit);
    });
    c.addEventListener('pointerleave', () => {
      this.hovered = undefined;
      this.invalidate();
    });
    c.addEventListener('dblclick', (ev) => {
      const rect = c.getBoundingClientRect();
      const hit = this.hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      if (!hit) return;
      // Bấm đúp ô có con (thư mục, file, class): zoom vào. Ô lá (hàm, API, bảng): mở code.
      if ((this.layout?.byId.get(hit)?.children.length ?? 0) > 0) {
        this.flyTo(hit);
        return;
      }
      const node = this.graph?.node(hit);
      if (node && node.kind !== 'folder') this.callbacks.onOpen(node.id);
    });
    c.addEventListener('keydown', (ev) => {
      // Alt+mũi tên dành cho Quay lại, không phải di chuyển bản đồ.
      if (ev.altKey) return;
      const step = 60;
      if (ev.key === '+' || ev.key === '=') this.zoomAt(this.width / 2, this.height / 2, 1.25);
      else if (ev.key === '-') this.zoomAt(this.width / 2, this.height / 2, 0.8);
      else if (ev.key === 'ArrowLeft') this.camera = { ...this.camera, x: this.camera.x + step };
      else if (ev.key === 'ArrowRight') this.camera = { ...this.camera, x: this.camera.x - step };
      else if (ev.key === 'ArrowUp') this.camera = { ...this.camera, y: this.camera.y + step };
      else if (ev.key === 'ArrowDown') this.camera = { ...this.camera, y: this.camera.y - step };
      else if (ev.key === '0') this.fit();
      else if (ev.key === 'Enter' && this.selected) this.callbacks.onOpen(this.selected);
      else return;
      ev.preventDefault();
      this.invalidate();
    });
  }

  private toScreen(r: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number } {
    const { scale, x, y } = this.camera;
    return { x: r.x * scale + x, y: r.y * scale + y, w: r.w * scale, h: r.h * scale };
  }

  private visible(s: { x: number; y: number; w: number; h: number }): boolean {
    return s.x + s.w >= 0 && s.y + s.h >= 0 && s.x <= this.width && s.y <= this.height;
  }

  private showChildren(r: LayoutRect, s: { w: number; h: number }): boolean {
    return r.children.length > 0 && (r.id === ROOT_ID || r.id === TABLES_ID || s.w * s.h >= CHILD_MIN_AREA);
  }

  /** Ô sâu nhất đang được vẽ tại điểm màn hình. */
  hitTest(sx: number, sy: number): string | undefined {
    if (!this.layout) return undefined;
    const roots = [this.layout.root, this.layout.tables].filter((r): r is LayoutRect => !!r);
    let found: string | undefined;
    const visit = (r: LayoutRect): void => {
      const s = this.toScreen(r);
      if (sx < s.x || sy < s.y || sx > s.x + s.w || sy > s.y + s.h) return;
      if (r.id !== ROOT_ID && r.id !== TABLES_ID && s.w >= HIT_MIN && s.h >= HIT_MIN) found = r.id;
      if (this.showChildren(r, s)) for (const c of r.children) visit(c);
    };
    for (const r of roots) visit(r);
    return found;
  }

  // ---------- vẽ ----------

  render(): FrameStats {
    const start = performance.now();
    this.dirty = false;
    const ctx = this.ctx;
    const t = this.theme;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = t.background;
    ctx.fillRect(0, 0, this.width, this.height);
    let drawn = 0;
    if (this.layout && this.graph) {
      const graph = this.graph;
      const draw = (r: LayoutRect): void => {
        const s = this.toScreen(r);
        if (!this.visible(s) || s.w < MIN_DRAW || s.h < MIN_DRAW) return;
        const node = r.id === ROOT_ID ? undefined : r.id === TABLES_ID ? undefined : graph.node(r.id);
        if (r.id === TABLES_ID) this.drawZone(s, L('Bảng DB', 'DB tables'));
        else if (node) {
          this.drawBox(node, r, s);
          drawn++;
        }
        if (this.showChildren(r, s)) for (const c of r.children) draw(c);
      };
      draw(this.layout.root);
      if (this.layout.tables) draw(this.layout.tables);
      this.drawPath();
      this.drawHover();
      this.drawSelection();
    }
    this.lastFrame = { drawn, ms: performance.now() - start };
    return this.lastFrame;
  }

  private fillFor(node: CodeNode): string {
    const t = this.theme;
    switch (node.kind) {
      case 'folder':
        return t.folderFill;
      case 'file':
        return t.fileFill;
      case 'class':
        return t.classFill;
      case 'route':
        return t.routeFill;
      case 'table':
        return t.tableFill;
      default:
        return t.functionFill;
    }
  }

  private textFor(node: CodeNode): string {
    const t = this.theme;
    if (node.kind === 'route') return t.routeText;
    if (node.kind === 'table') return t.tableText;
    if (node.kind === 'function' || node.kind === 'method') return t.functionText;
    return t.foreground;
  }

  private drawZone(s: { x: number; y: number; w: number; h: number }, label: string): void {
    const ctx = this.ctx;
    ctx.fillStyle = withAlpha(this.theme.tableFill, 0.08);
    ctx.fillRect(s.x, s.y, s.w, s.h);
    ctx.strokeStyle = withAlpha(this.theme.tableFill, 0.5);
    ctx.lineWidth = 1;
    ctx.strokeRect(s.x + 0.5, s.y + 0.5, s.w - 1, s.h - 1);
    this.label(label, s.x, s.y, s.w, s.h * HEADER, this.theme.foreground, true);
  }

  private drawBox(node: CodeNode, r: LayoutRect, s: { x: number; y: number; w: number; h: number }): void {
    const ctx = this.ctx;
    const t = this.theme;
    const container = r.children.length > 0;
    const tint = this.overlay?.tint.get(node.id);
    const dim = this.overlay
      ? !container && tint === undefined && node.id !== this.selected
      : this.selected !== undefined && !container && node.id !== this.selected && !this.highlight.has(node.id);
    ctx.globalAlpha = dim ? 0.45 : node.isTest ? 0.75 : 1;
    ctx.fillStyle = this.fillFor(node);
    ctx.fillRect(s.x, s.y, s.w, s.h);
    if (tint && !container) {
      ctx.fillStyle = tint;
      ctx.fillRect(s.x, s.y, s.w, s.h);
    }
    if (node.id === this.hovered && !container) {
      ctx.fillStyle = withAlpha(t.focus, 0.22);
      ctx.fillRect(s.x, s.y, s.w, s.h);
    }
    if (s.w > 3 && s.h > 3) {
      ctx.strokeStyle = t.border;
      ctx.lineWidth = 1;
      ctx.strokeRect(s.x + 0.5, s.y + 0.5, s.w - 1, s.h - 1);
    }
    ctx.globalAlpha = 1;
    if (tint && (container || s.w > 3)) {
      ctx.strokeStyle = withAlpha(tint, 1);
      ctx.lineWidth = container ? 2 : 1.5;
      ctx.strokeRect(s.x + 1, s.y + 1, s.w - 2, s.h - 2);
    }
    const name = node.kind === 'file' || node.kind === 'folder' ? node.name : node.kind === 'method' ? node.name : node.qualifiedName;
    if (container) {
      // Nhãn trong dải đầu; con nằm dưới dải này nên chữ không đè.
      this.label(name, s.x, s.y, s.w, Math.max(s.h * HEADER, 0), this.textFor(node), node.kind === 'folder');
    } else {
      this.label(name, s.x, s.y, s.w, s.h, this.textFor(node), false);
    }
  }

  /** Vẽ chữ trong hộp (x,y,w,h), tự chọn cỡ chữ và cắt bằng "…"; không vẽ nếu quá nhỏ. */
  private label(text: string, x: number, y: number, w: number, h: number, color: string, bold: boolean): void {
    const size = Math.min(13, Math.floor(h * 0.62));
    if (size < 8 || w < 18) return;
    const ctx = this.ctx;
    ctx.font = `${bold ? '600 ' : ''}${size}px ${this.theme.font}`;
    const maxW = w - 8;
    let shown = text;
    let width = ctx.measureText(shown).width;
    if (width > maxW) {
      // Ước lượng rồi chỉnh: tránh measureText nhiều lần.
      let n = Math.max(1, Math.floor((text.length * maxW) / width) - 1);
      shown = `${text.slice(0, n)}…`;
      width = ctx.measureText(shown).width;
      while (n > 1 && width > maxW) {
        n--;
        shown = `${text.slice(0, n)}…`;
        width = ctx.measureText(shown).width;
      }
      if (width > maxW) return;
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(shown, x + 4, y + Math.min(h / 2, size * 0.9 + 2));
    ctx.restore();
  }

  private center(id: string): { x: number; y: number } | undefined {
    const r = this.layout?.byId.get(id);
    if (!r) return undefined;
    const s = this.toScreen(r);
    return { x: s.x + s.w / 2, y: s.y + s.h / 2 };
  }

  /** Các chặng của đường đi (chỉ đường), đánh số. */
  private drawPath(): void {
    const path = this.overlay?.path;
    if (!path || path.length === 0) return;
    const ctx = this.ctx;
    path.forEach((e, i) => {
      const from = this.center(e.from);
      const to = this.center(e.to);
      if (!from || !to) return;
      ctx.strokeStyle = this.theme.focus;
      ctx.fillStyle = this.theme.focus;
      ctx.lineWidth = 3;
      ctx.setLineDash(e.confidence === 'inferred' ? [8, 5] : []);
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
      ctx.setLineDash([]);
      const angle = Math.atan2(to.y - from.y, to.x - from.x);
      ctx.beginPath();
      ctx.moveTo(to.x, to.y);
      ctx.lineTo(to.x - 12 * Math.cos(angle - 0.4), to.y - 12 * Math.sin(angle - 0.4));
      ctx.lineTo(to.x - 12 * Math.cos(angle + 0.4), to.y - 12 * Math.sin(angle + 0.4));
      ctx.closePath();
      ctx.fill();
      // Số thứ tự chặng ở giữa đoạn.
      const mx = (from.x + to.x) / 2;
      const my = (from.y + to.y) / 2;
      ctx.beginPath();
      ctx.arc(mx, my, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold 11px ${this.theme.font}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), mx, my + 0.5);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    });
  }

  /** Viền ô đang rê chuột, vẽ sau cùng để con không che. */
  private drawHover(): void {
    if (!this.hovered || this.hovered === this.selected) return;
    const r = this.layout?.byId.get(this.hovered);
    if (!r) return;
    const s = this.toScreen(r);
    this.ctx.strokeStyle = this.theme.focus;
    this.ctx.lineWidth = 2;
    this.ctx.strokeRect(s.x + 1, s.y + 1, s.w - 2, s.h - 2);
  }

  /** Đường nối từ node đang chọn: nét liền = chắc chắn, nét đứt = suy đoán. */
  private drawSelection(): void {
    if (!this.selected || !this.graph || !this.layout) return;
    const ctx = this.ctx;
    const t = this.theme;
    const sel = this.layout.byId.get(this.selected);
    const me = this.center(this.selected);
    if (!sel || !me) return;
    const line = (e: CodeEdge, incoming: boolean): void => {
      const other = this.center(incoming ? e.from : e.to);
      if (!other) return;
      const from = incoming ? other : me;
      const to = incoming ? me : other;
      ctx.strokeStyle = incoming ? t.callerLine : t.calleeLine;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = 1.6;
      ctx.setLineDash(e.confidence === 'inferred' ? [6, 4] : []);
      const mx = (from.x + to.x) / 2;
      const my = (from.y + to.y) / 2 - Math.min(80, Math.abs(to.x - from.x) * 0.15);
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.quadraticCurveTo(mx, my, to.x, to.y);
      ctx.stroke();
      ctx.setLineDash([]);
      // Mũi tên ở đầu đích.
      const angle = Math.atan2(to.y - my, to.x - mx);
      ctx.beginPath();
      ctx.moveTo(to.x, to.y);
      ctx.lineTo(to.x - 9 * Math.cos(angle - 0.4), to.y - 9 * Math.sin(angle - 0.4));
      ctx.lineTo(to.x - 9 * Math.cos(angle + 0.4), to.y - 9 * Math.sin(angle + 0.4));
      ctx.closePath();
      ctx.fill();
    };
    for (const e of this.graph.incomingOf(this.selected)) if (e.kind !== 'imports') line(e, true);
    for (const e of this.graph.outgoingOf(this.selected)) if (e.kind !== 'imports') line(e, false);
    const s = this.toScreen(sel);
    ctx.strokeStyle = t.focus;
    ctx.lineWidth = 2.5;
    ctx.strokeRect(s.x - 1, s.y - 1, s.w + 2, s.h + 2);
  }
}
