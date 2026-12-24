import type { CodeEdge, CodeNode, Confidence, EdgeKind } from './model.js';

/** Truy vấn trên đồ thị code. Thuần TypeScript, dùng được cả trong webview. */

export interface Neighbor {
  node: CodeNode;
  edge: CodeEdge;
}

export interface ImpactItem {
  node: CodeNode;
  /** Số bước từ node bị sửa. */
  depth: number;
  /** Các cạnh từ node bị ảnh hưởng đi tới node bị sửa (theo chiều cạnh gốc). */
  path: CodeEdge[];
  /** `inferred` nếu đường đi có ít nhất một cạnh suy đoán. */
  confidence: Confidence;
}

export interface ImpactOptions {
  maxDepth?: number;
  /** Bỏ qua cạnh inferred. */
  certainOnly?: boolean;
}

/** Cạnh mang nghĩa "phụ thuộc hành vi": sửa đích thì nguồn có thể hỏng. */
const IMPACT_KINDS: ReadonlySet<EdgeKind> = new Set(['calls', 'handles', 'tests', 'uses', 'reads', 'writes']);
/** Cạnh dùng để chỉ đường A -> B. */
const PATH_KINDS: ReadonlySet<EdgeKind> = new Set(['calls', 'handles', 'uses', 'reads', 'writes', 'tests']);

export class CodeGraph {
  private readonly byId = new Map<string, CodeNode>();
  private readonly outgoing = new Map<string, CodeEdge[]>();
  private readonly incoming = new Map<string, CodeEdge[]>();
  private readonly children = new Map<string, CodeNode[]>();

  constructor(
    readonly nodes: readonly CodeNode[],
    readonly edges: readonly CodeEdge[],
  ) {
    for (const n of nodes) {
      this.byId.set(n.id, n);
      if (n.parentId) {
        const list = this.children.get(n.parentId) ?? [];
        list.push(n);
        this.children.set(n.parentId, list);
      }
    }
    for (const e of edges) {
      const out = this.outgoing.get(e.from) ?? [];
      out.push(e);
      this.outgoing.set(e.from, out);
      const inc = this.incoming.get(e.to) ?? [];
      inc.push(e);
      this.incoming.set(e.to, inc);
    }
  }

  node(id: string): CodeNode | undefined {
    return this.byId.get(id);
  }

  childrenOf(id: string): readonly CodeNode[] {
    return this.children.get(id) ?? [];
  }

  outgoingOf(id: string): readonly CodeEdge[] {
    return this.outgoing.get(id) ?? [];
  }

  incomingOf(id: string): readonly CodeEdge[] {
    return this.incoming.get(id) ?? [];
  }

  /** Ai gọi/dùng/xử lý/test node này (một tầng). */
  callersOf(id: string, kinds: ReadonlySet<EdgeKind> = IMPACT_KINDS): Neighbor[] {
    return this.incomingOf(id)
      .filter((e) => kinds.has(e.kind))
      .map((edge) => ({ edge, node: this.byId.get(edge.from) }))
      .filter((x): x is Neighbor => x.node !== undefined);
  }

  /** Node này gọi/dùng/đọc/ghi những gì (một tầng). */
  calleesOf(id: string, kinds: ReadonlySet<EdgeKind> = IMPACT_KINDS): Neighbor[] {
    return this.outgoingOf(id)
      .filter((e) => kinds.has(e.kind))
      .map((edge) => ({ edge, node: this.byId.get(edge.to) }))
      .filter((x): x is Neighbor => x.node !== undefined);
  }

  /**
   * Sửa `id` thì ảnh hưởng tới đâu: đi ngược cạnh nhiều tầng (BFS, mỗi node thăm một lần nên không treo khi có vòng).
   * Sửa một class/file thì tính cả các node con của nó.
   */
  impactOf(id: string, options: ImpactOptions = {}): ImpactItem[] {
    const maxDepth = options.maxDepth ?? 20;
    const start = this.byId.get(id);
    if (!start) return [];
    const seeds = [start, ...this.descendants(id)];
    const visited = new Set(seeds.map((n) => n.id));
    const result: ImpactItem[] = [];
    let frontier: { id: string; path: CodeEdge[]; inferred: boolean }[] = seeds.map((n) => ({ id: n.id, path: [], inferred: false }));
    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
      const next: typeof frontier = [];
      for (const item of frontier) {
        for (const edge of this.incomingOf(item.id)) {
          if (!IMPACT_KINDS.has(edge.kind)) continue;
          if (options.certainOnly && edge.confidence === 'inferred') continue;
          if (visited.has(edge.from)) continue;
          const node = this.byId.get(edge.from);
          if (!node) continue;
          visited.add(edge.from);
          const path = [edge, ...item.path];
          const inferred = item.inferred || edge.confidence === 'inferred';
          result.push({ node, depth, path, confidence: inferred ? 'inferred' : 'certain' });
          next.push({ id: edge.from, path, inferred });
        }
      }
      frontier = next;
    }
    return result;
  }

  /** Đường ngắn nhất từ a tới b theo chiều cạnh (BFS). Không có đường: null. */
  findPath(fromId: string, toId: string, options: { certainOnly?: boolean; maxDepth?: number } = {}): CodeEdge[] | null {
    if (fromId === toId) return [];
    if (!this.byId.has(fromId) || !this.byId.has(toId)) return null;
    const maxDepth = options.maxDepth ?? 30;
    const prev = new Map<string, CodeEdge>();
    const visited = new Set([fromId]);
    let frontier = [fromId];
    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const edge of this.outgoingOf(id)) {
          if (!PATH_KINDS.has(edge.kind)) continue;
          if (options.certainOnly && edge.confidence === 'inferred') continue;
          if (visited.has(edge.to)) continue;
          visited.add(edge.to);
          prev.set(edge.to, edge);
          if (edge.to === toId) {
            const path: CodeEdge[] = [];
            for (let cur: string | undefined = toId; cur && cur !== fromId; ) {
              const e = prev.get(cur);
              if (!e) break;
              path.unshift(e);
              cur = e.from;
            }
            return path;
          }
          next.push(edge.to);
        }
      }
      frontier = next;
    }
    return null;
  }

  /** Mọi node con cháu theo parentId. */
  descendants(id: string): CodeNode[] {
    const out: CodeNode[] = [];
    const stack = [...this.childrenOf(id)];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const n = stack.pop();
      if (!n || seen.has(n.id)) continue;
      seen.add(n.id);
      out.push(n);
      stack.push(...this.childrenOf(n.id));
    }
    return out;
  }
}
