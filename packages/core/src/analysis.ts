import type { CodeGraph } from './graph.js';
import { L } from './l10n.js';
import type { CodeEdge, CodeNode, Confidence } from './model.js';

/**
 * "Sửa thì ảnh hưởng gì" và "chỉ đường". Thuần TypeScript, chạy được trong webview.
 * Bản đồ đọc code tĩnh nên chỉ là gợi ý: không kết luận "an toàn".
 */

export const STATIC_LIMITS_NOTE =
  'Bản đồ đọc code tĩnh: có thể bỏ sót lời gọi qua tên chuỗi, event, queue, dependency injection, reflection hay code sinh ra lúc chạy. Không thấy ảnh hưởng không có nghĩa là không có.';

/** STATIC_LIMITS_NOTE theo ngôn ngữ giao diện. */
export function staticLimitsNote(): string {
  return L(
    STATIC_LIMITS_NOTE,
    'The map reads code statically: it can miss calls made through string names, events, queues, dependency injection, reflection or code generated at runtime. Seeing no impact does not mean there is none.',
  );
}

export type ImpactCategory = 'api' | 'test' | 'code';

export interface ImpactEntry {
  node: CodeNode;
  /** Số bước tới node bị sửa gần nhất. */
  depth: number;
  /** Chuỗi id từ node bị ảnh hưởng đi tới node bị sửa: [node này, ..., node bị sửa]. */
  chain: string[];
  /** Node bị sửa mà nó phụ thuộc vào. */
  seed: string;
  confidence: Confidence;
  category: ImpactCategory;
}

export interface ImpactReport {
  seeds: CodeNode[];
  /** Dựa hoàn toàn trên liên kết chắc chắn. */
  certain: ImpactEntry[];
  /** Chỉ tới được khi đi qua ít nhất một liên kết suy đoán. */
  inferred: ImpactEntry[];
  counts: { api: number; code: number; test: number; inferred: number };
}

function categoryOf(node: CodeNode, viaTests: boolean): ImpactCategory {
  if (node.kind === 'route') return 'api';
  if (node.isTest || viaTests) return 'test';
  return 'code';
}

/** Gộp vùng ảnh hưởng của nhiều node bị sửa (ví dụ các hàm trong git diff). */
export function impactReport(graph: CodeGraph, seedIds: readonly string[], options: { maxDepth?: number } = {}): ImpactReport {
  const seeds = seedIds.map((id) => graph.node(id)).filter((n): n is CodeNode => n !== undefined);
  const excluded = new Set<string>();
  for (const s of seeds) {
    excluded.add(s.id);
    for (const d of graph.descendants(s.id)) excluded.add(d.id);
  }
  const collect = (certainOnly: boolean): Map<string, ImpactEntry> => {
    const best = new Map<string, ImpactEntry>();
    for (const seed of seeds) {
      for (const item of graph.impactOf(seed.id, { certainOnly, ...(options.maxDepth ? { maxDepth: options.maxDepth } : {}) })) {
        if (excluded.has(item.node.id)) continue;
        const prev = best.get(item.node.id);
        if (prev && prev.depth <= item.depth) continue;
        const first = item.path[0];
        const viaTests = first?.kind === 'tests';
        const chain = [item.node.id, ...item.path.map((e) => e.to)];
        best.set(item.node.id, {
          node: item.node,
          depth: item.depth,
          chain,
          seed: chain[chain.length - 1] ?? seed.id,
          confidence: item.confidence,
          category: categoryOf(item.node, viaTests),
        });
      }
    }
    return best;
  };
  const certainMap = collect(true);
  const allMap = collect(false);
  const order = (a: ImpactEntry, b: ImpactEntry) => a.depth - b.depth || (a.node.qualifiedName < b.node.qualifiedName ? -1 : 1);
  const certain = [...certainMap.values()].sort(order);
  const inferred = [...allMap.values()].filter((e) => !certainMap.has(e.node.id)).map((e) => ({ ...e, confidence: 'inferred' as const })).sort(order);
  return {
    seeds,
    certain,
    inferred,
    counts: {
      api: certain.filter((e) => e.category === 'api').length,
      code: certain.filter((e) => e.category === 'code').length,
      test: certain.filter((e) => e.category === 'test').length,
      inferred: inferred.length,
    },
  };
}

export interface RouteResult {
  /** forward: từ A tới B; reverse: chỉ có đường từ B tới A; none: không có đường nào. */
  direction: 'forward' | 'reverse' | 'none';
  /** Các chặng theo chiều cạnh (rỗng khi none). */
  steps: CodeEdge[];
  /** Có liên kết suy đoán trên đường. */
  inferred: boolean;
}

/** Chỉ đường A -> B; không có thì thử B -> A. Ưu tiên đường chỉ gồm liên kết chắc chắn. */
export function findRoute(graph: CodeGraph, fromId: string, toId: string): RouteResult {
  const attempt = (a: string, b: string): CodeEdge[] | null => graph.findPath(a, b, { certainOnly: true }) ?? graph.findPath(a, b);
  const forward = attempt(fromId, toId);
  if (forward) return { direction: 'forward', steps: forward, inferred: forward.some((e) => e.confidence === 'inferred') };
  const reverse = attempt(toId, fromId);
  if (reverse) return { direction: 'reverse', steps: reverse, inferred: reverse.some((e) => e.confidence === 'inferred') };
  return { direction: 'none', steps: [], inferred: false };
}

/** Các node trên đường đi theo thứ tự. */
export function routeNodes(steps: readonly CodeEdge[]): string[] {
  if (steps.length === 0) return [];
  return [steps[0]?.from ?? '', ...steps.map((e) => e.to)];
}
