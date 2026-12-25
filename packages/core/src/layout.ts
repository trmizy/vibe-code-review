import { L } from './l10n.js';
import type { CodeNode } from './model.js';

/**
 * Bố cục bản đồ: treemap lồng nhau thư mục > file > class/hàm > method.
 *
 * - Diện tích theo số dòng, nén bằng lũy thừa (mặc định 0.6) để hàm ngắn vẫn thấy được.
 * - Ổn định: chỉ phụ thuộc vào cây node và số dòng; thứ tự con sắp theo tên (không theo kích thước),
 *   nên quét lại mà code không đổi thì bản đồ giữ nguyên, và thêm/sửa một hàm chỉ làm xê dịch vùng gần nó.
 * - Bảng DB nằm ở một khu riêng bên phải.
 */

export interface LayoutRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
  children: LayoutRect[];
}

export interface MapLayout {
  width: number;
  height: number;
  /** Cây chính (thư mục, file, code). */
  root: LayoutRect;
  /** Khu bảng DB (có thể rỗng). */
  tables: LayoutRect | undefined;
  byId: Map<string, LayoutRect>;
}

export interface LayoutOptions {
  width?: number;
  height?: number;
  exponent?: number;
}

export const ROOT_ID = '<root>';
export const TABLES_ID = '<tables>';

/** Tỉ lệ phần đầu (nhãn) và lề bên trong một ô chứa. */
const HEADER = 0.14;
const PAD = 0.025;

const KIND_ORDER: Record<string, number> = { folder: 0, file: 1, class: 2, route: 3, function: 4, method: 5, table: 6 };

interface TreeNode {
  id: string;
  name: string;
  kind: string;
  lines: number;
  children: TreeNode[];
  weight: number;
}

function compareNodes(a: TreeNode, b: TreeNode): number {
  return (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : 1);
}

function buildTree(nodes: readonly CodeNode[]): { root: TreeNode; tables: TreeNode } {
  const byId = new Map<string, TreeNode>();
  const root: TreeNode = { id: ROOT_ID, name: '', kind: 'folder', lines: 0, children: [], weight: 0 };
  const tables: TreeNode = { id: TABLES_ID, name: L('Bảng DB', 'DB tables'), kind: 'folder', lines: 0, children: [], weight: 0 };
  for (const n of nodes) {
    byId.set(n.id, {
      id: n.id,
      name: n.name,
      kind: n.kind,
      lines: Math.max(1, n.endLine - n.startLine + 1),
      children: [],
      weight: 0,
    });
  }
  for (const n of nodes) {
    const t = byId.get(n.id);
    if (!t) continue;
    if (n.kind === 'table') {
      tables.children.push(t);
      continue;
    }
    const parent = n.parentId ? byId.get(n.parentId) : undefined;
    // Cha là bảng hoặc không tồn tại: treo vào gốc.
    if (parent && parent.kind !== 'table') parent.children.push(t);
    else root.children.push(t);
  }
  return { root, tables };
}

function computeWeights(t: TreeNode, exponent: number): number {
  // Sắp trước khi cộng: cộng số thực theo thứ tự cố định để kết quả không phụ thuộc thứ tự đầu vào.
  t.children.sort(compareNodes);
  let sum = 0;
  for (const c of t.children) sum += computeWeights(c, exponent);
  const own = Math.pow(t.lines, exponent);
  // Ô chứa lớn hơn tổng con một chút để có chỗ cho nhãn và lề.
  t.weight = t.children.length > 0 ? Math.max(own, sum / (1 - HEADER - 2 * PAD) / (1 - 2 * PAD)) : Math.max(own, 1);
  return t.weight;
}

/** Squarified treemap giữ nguyên thứ tự (chia theo dải). */
function squarify(items: TreeNode[], x: number, y: number, w: number, h: number, out: { node: TreeNode; x: number; y: number; w: number; h: number }[]): void {
  const total = items.reduce((s, i) => s + i.weight, 0);
  if (items.length === 0 || total <= 0 || w <= 0 || h <= 0) return;
  const scale = (w * h) / total;
  let i = 0;
  let cx = x;
  let cy = y;
  let cw = w;
  let ch = h;
  while (i < items.length) {
    const horizontal = cw >= ch; // dải đặt dọc theo cạnh ngắn
    const side = horizontal ? ch : cw;
    const row: TreeNode[] = [];
    let rowArea = 0;
    let best = Infinity;
    while (i < items.length) {
      const item = items[i];
      if (!item) break;
      const area = item.weight * scale;
      const nextArea = rowArea + area;
      const thickness = nextArea / side;
      let worst = 0;
      for (const r of [...row, item]) {
        const len = (r.weight * scale) / thickness;
        worst = Math.max(worst, Math.max(len / thickness, thickness / len));
      }
      if (row.length > 0 && worst > best) break;
      row.push(item);
      rowArea = nextArea;
      best = worst;
      i++;
    }
    const thickness = rowArea / side;
    let offset = 0;
    for (const r of row) {
      const len = (r.weight * scale) / thickness;
      if (horizontal) out.push({ node: r, x: cx, y: cy + offset, w: thickness, h: len });
      else out.push({ node: r, x: cx + offset, y: cy, w: len, h: thickness });
      offset += len;
    }
    if (horizontal) {
      cx += thickness;
      cw -= thickness;
    } else {
      cy += thickness;
      ch -= thickness;
    }
  }
}

function place(t: TreeNode, x: number, y: number, w: number, h: number, depth: number, byId: Map<string, LayoutRect>): LayoutRect {
  const rect: LayoutRect = { id: t.id, x, y, w, h, depth, children: [] };
  byId.set(t.id, rect);
  if (t.children.length === 0) return rect;
  const isRoot = t.id === ROOT_ID;
  const pad = isRoot ? 0 : Math.min(w, h) * PAD;
  const header = isRoot ? 0 : h * HEADER;
  const ix = x + pad;
  const iy = y + pad + header;
  const iw = w - 2 * pad;
  const ih = h - 2 * pad - header;
  const cells: { node: TreeNode; x: number; y: number; w: number; h: number }[] = [];
  squarify(t.children, ix, iy, iw, ih, cells);
  for (const c of cells) {
    // Khe nhỏ giữa các ô anh em.
    const gap = Math.min(c.w, c.h) * 0.03;
    rect.children.push(place(c.node, c.x + gap / 2, c.y + gap / 2, Math.max(0, c.w - gap), Math.max(0, c.h - gap), depth + 1, byId));
  }
  return rect;
}

export function computeLayout(nodes: readonly CodeNode[], options: LayoutOptions = {}): MapLayout {
  const width = options.width ?? 1600;
  const height = options.height ?? 1000;
  const exponent = options.exponent ?? 0.6;
  const { root, tables } = buildTree(nodes);
  computeWeights(root, exponent);
  computeWeights(tables, exponent);
  const byId = new Map<string, LayoutRect>();
  const hasTables = tables.children.length > 0;
  const tablesShare = hasTables ? Math.min(0.25, Math.max(0.1, tables.weight / (tables.weight + root.weight))) : 0;
  const mainWidth = width * (1 - tablesShare);
  const gutter = hasTables ? width * 0.01 : 0;
  const rootRect = place(root, 0, 0, mainWidth - gutter, height, 0, byId);
  const tablesRect = hasTables ? place(tables, mainWidth, 0, width - mainWidth, height, 0, byId) : undefined;
  return { width, height, root: rootRect, tables: tablesRect, byId };
}
