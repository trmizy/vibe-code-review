import type { CodeNode } from '../model.js';
import type { OutboundFact } from '../parse/facts.js';

/** Đoạn đường dẫn là tham số: `:id`, `*slug`, `{id}`, `<int:id>`, `[id]`. */
function isParam(seg: string): boolean {
  return seg.startsWith(':') || seg.startsWith('*') || /^\{.*\}$/.test(seg) || /^<.*>$/.test(seg) || /^\[.*\]$/.test(seg);
}

export function pathSegments(path: string): string[] {
  return path
    .replace(/[?#].*$/, '')
    .split('/')
    .filter(Boolean);
}

function segmentsMatch(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? '';
    const y = b[i] ?? '';
    if (x === y || isParam(x) || isParam(y)) continue;
    if (x.toLowerCase() !== y.toLowerCase()) return false;
  }
  return true;
}

/** Route HTTP `GET /api/orders/:id` -> [method, segments]. */
function httpRoute(node: CodeNode): [string, string[]] | undefined {
  const m = /^([A-Z]+) (\/\S*)$/.exec(node.qualifiedName);
  return m?.[1] && m[2] !== undefined ? [m[1], pathSegments(m[2])] : undefined;
}

/** Độ khớp từ cuối đường dẫn: chữ trùng chữ 2 điểm, tham số gặp tham số 1 điểm, chữ gặp tham số 0 điểm. */
function literalScore(route: string[], call: string[]): number {
  let score = 0;
  for (let i = 1; i <= call.length; i++) {
    const r = route[route.length - i] ?? '';
    const c = call[call.length - i] ?? '';
    if (isParam(r) && isParam(c)) score += 1;
    else if (!isParam(r) && !isParam(c) && r.toLowerCase() === c.toLowerCase()) score += 2;
  }
  return score;
}

function mostSpecific<T extends readonly [CodeNode, [string, string[]]]>(candidates: readonly T[], call: string[]): T[] {
  let best = -1;
  let out: T[] = [];
  for (const c of candidates) {
    const s = literalScore(c[1][1], call);
    if (s > best) {
      best = s;
      out = [c];
    } else if (s === best) out.push(c);
  }
  return out;
}

/** Nhiều hơn số này route khớp: quá mơ hồ, không nối. */
const MAX_CANDIDATES = 3;

/**
 * Ghép lời gọi ra ngoài với điểm vào: HTTP theo method + đường dẫn (tham số khớp mọi giá trị),
 * message theo loại + tên kênh. Trả về danh sách [fact, route] để tạo cạnh `inferred`.
 */
export function matchOutbound(facts: readonly OutboundFact[], routes: readonly CodeNode[]): [OutboundFact, CodeNode][] {
  const http = routes.map((r) => [r, httpRoute(r)] as const).filter((x): x is readonly [CodeNode, [string, string[]]] => x[1] !== undefined);
  const byChannel = new Map<string, CodeNode[]>();
  for (const r of routes) {
    const sp = r.qualifiedName.indexOf(' ');
    if (sp < 0) continue;
    const key = r.qualifiedName.toLowerCase();
    byChannel.set(key, [...(byChannel.get(key) ?? []), r]);
  }
  const out: [OutboundFact, CodeNode][] = [];
  for (const fact of facts) {
    if (fact.http) {
      const segs = pathSegments(fact.http.path);
      if (segs.filter((s) => !isParam(s)).length === 0) continue;
      const method = fact.http.method.toUpperCase();
      const exact = http.filter(([, [m, rs]]) => (m === method || m === 'ANY' || m === 'ALL') && segmentsMatch(rs, segs));
      // Đường dẫn có tiền tố là biến: so phần đuôi của route.
      const candidates =
        exact.length > 0 || !fact.http.prefixUnknown
          ? exact
          : http.filter(([, [m, rs]]) => (m === method || m === 'ANY' || m === 'ALL') && rs.length > segs.length && segmentsMatch(rs.slice(rs.length - segs.length), segs));
      // Route cụ thể nhất thắng: `/sessions/no-show-reports` khớp đúng chữ thì không nối sang `/sessions/:id`.
      const best = mostSpecific(candidates, segs);
      if (best.length === 0 || best.length > MAX_CANDIDATES) continue;
      for (const [route] of best) out.push([fact, route]);
    } else if (fact.message) {
      for (const kind of fact.message.kinds) {
        for (const route of byChannel.get(`${kind} ${fact.message.channel}`.toLowerCase()) ?? []) out.push([fact, route]);
      }
    }
  }
  return out;
}
