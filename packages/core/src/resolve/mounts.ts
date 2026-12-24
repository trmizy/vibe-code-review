import { joinRoutePath } from '../parse/routePath.js';
import { symbolId, type CodeNode } from '../model.js';
import type { FileFacts, MountFact } from '../parse/facts.js';
import type { FileUnit } from './resolver.js';

/** Route HTTP: `GET /orders`, `ANY /api/x`. Các điểm vào khác (MESSAGE, QUERY...) không có tiền tố đường dẫn. */
const HTTP_ROUTE = /^([A-Z]+) (\/.*)$/;

export type ModuleLookup = (unit: FileUnit, source: string) => string | undefined;

/** File đích của một mount: theo module viết thẳng, hoặc theo tên import (Python thử cả module con). */
function mountTarget(unit: FileUnit, mount: MountFact, lookup: ModuleLookup): string | undefined {
  if (mount.source) return lookup(unit, mount.source);
  if (!mount.local) return undefined;
  const imp = (unit.facts.imports ?? []).find((i) => i.local === mount.local);
  if (!imp) return undefined;
  if (imp.imported !== '*' && imp.imported !== 'default' && unit.language === 'python') {
    const sub = lookup(unit, `${imp.source}${imp.source.endsWith('.') ? '' : '.'}${imp.imported}`);
    if (sub) return sub;
  }
  return lookup(unit, imp.source);
}

/**
 * Ghép tiền tố của mount vào route HTTP của module đích, kể cả nhiều tầng (urls gốc -> app/urls -> api/urls).
 * Trả về bản sao các unit có route đổi tên (id mới, tham chiếu `from` cập nhật theo) và bảng id cũ -> id mới
 * để đổi theo các cạnh adapter đã tạo sẵn. Unit gốc không bị sửa.
 * Một module bị gắn ở nhiều tiền tố khác nhau: lấy tiền tố đầu tiên theo thứ tự file (hạn chế đã biết).
 */
export function applyRouteMounts(units: readonly FileUnit[], lookup: ModuleLookup): { units: FileUnit[]; renamed: Map<string, string> } {
  const allRenamed = new Map<string, string>();
  // file đích -> [file khai báo mount, tiền tố]
  const parents = new Map<string, { from: string; prefix: string }>();
  for (const unit of units) {
    for (const mount of unit.facts.mounts ?? []) {
      const target = mountTarget(unit, mount, lookup);
      if (!target || target === unit.path || parents.has(target)) continue;
      parents.set(target, { from: unit.path, prefix: mount.prefix });
    }
  }
  if (parents.size === 0) return { units: [...units], renamed: allRenamed };

  const fullPrefix = (file: string): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let cur = parents.get(file);
    let at = file;
    while (cur && !seen.has(at)) {
      seen.add(at);
      parts.unshift(cur.prefix);
      at = cur.from;
      cur = parents.get(at);
    }
    return joinRoutePath(...parts);
  };

  const out = units.map((unit) => {
    if (!parents.has(unit.path)) return unit;
    const prefix = fullPrefix(unit.path);
    if (prefix === '/') return unit;
    const renamed = new Map<string, string>();
    const nodes: CodeNode[] = unit.nodes.map((n) => {
      if (n.kind !== 'route') return n;
      const m = HTTP_ROUTE.exec(n.qualifiedName);
      if (!m) return n;
      const qualifiedName = `${m[1]} ${joinRoutePath(prefix, m[2])}`;
      const id = symbolId('route', n.file, qualifiedName);
      renamed.set(n.id, id);
      return { ...n, id, name: qualifiedName, qualifiedName };
    });
    if (renamed.size === 0) return unit;
    for (const [from, to] of renamed) allRenamed.set(from, to);
    const facts: FileFacts = {
      ...unit.facts,
      refs: unit.facts.refs.map((r) => (renamed.has(r.from) ? { ...r, from: renamed.get(r.from) ?? r.from } : r)),
      db: unit.facts.db.map((d) => (renamed.has(d.from) ? { ...d, from: renamed.get(d.from) ?? d.from } : d)),
    };
    const reparented = nodes.map((n): CodeNode => {
      const parent = n.parentId ? renamed.get(n.parentId) : undefined;
      return parent ? { ...n, parentId: parent } : n;
    });
    return { ...unit, nodes: reparented, facts };
  });
  return { units: out, renamed: allRenamed };
}
