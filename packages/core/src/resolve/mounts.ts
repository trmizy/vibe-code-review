import { joinRoutePath } from '../parse/routePath.js';
import { symbolId, type CodeNode } from '../model.js';
import type { FileFacts, MountFact } from '../parse/facts.js';
import type { FileUnit } from './resolver.js';

/** Route HTTP: `GET /orders`, `ANY /api/x`. Các điểm vào khác (MESSAGE, QUERY...) không có tiền tố đường dẫn. */
const HTTP_ROUTE = /^([A-Z]+) (\/.*)$/;

/** File đích của một module (Go/Java...: cả package nên có thể nhiều file). `source` undefined: package của chính file. */
export type ModuleLookup = (unit: FileUnit, source: string | undefined) => string[];

/** File đích của một mount: theo module viết thẳng, hoặc theo tên import (Python thử cả module con). */
function mountTargets(unit: FileUnit, mount: MountFact, lookup: ModuleLookup): string[] {
  if (mount.samePackage) return lookup(unit, undefined);
  if (mount.source) return lookup(unit, mount.source);
  if (!mount.local) return [];
  const imp = (unit.facts.imports ?? []).find((i) => i.local === mount.local);
  if (!imp) return [];
  // `from pkg import mod` (Python), `use crate::routes;` (Rust): tên được import là module con.
  if (imp.imported !== '*' && imp.imported !== 'default') {
    const sub = lookup(unit, `${imp.source}${imp.source.endsWith('.') ? '' : '.'}${imp.imported}`);
    if (sub.length > 0) return sub;
  }
  return lookup(unit, imp.source);
}

/** Khoá của nơi nhận tiền tố: cả file, hoặc một hàm trong file. */
const key = (file: string, fn?: string): string => (fn ? `${file}#${fn}` : file);

/**
 * Ghép tiền tố của mount vào route HTTP của module đích, kể cả nhiều tầng (urls gốc -> app/urls -> api/urls).
 * Mount có `fn`: chỉ route đăng ký trong hàm đó (Go `ArticlesRegister(v1.Group("/articles"))`).
 * Trả về bản sao các unit có route đổi tên (id mới, tham chiếu `from` cập nhật theo) và bảng id cũ -> id mới
 * để đổi theo các cạnh adapter đã tạo sẵn. Unit gốc không bị sửa.
 * Một module bị gắn ở nhiều tiền tố khác nhau: lấy tiền tố đầu tiên theo thứ tự file (hạn chế đã biết).
 */
export function applyRouteMounts(units: readonly FileUnit[], lookup: ModuleLookup): { units: FileUnit[]; renamed: Map<string, string> } {
  const allRenamed = new Map<string, string>();
  // nơi nhận (file hoặc file#hàm) -> [nơi khai báo mount, tiền tố]
  const parents = new Map<string, { from: string; fromFile: string; prefix: string }>();
  const byPath = new Map(units.map((u) => [u.path, u]));
  for (const unit of units) {
    for (const mount of unit.facts.mounts ?? []) {
      for (const target of mountTargets(unit, mount, lookup)) {
        if (mount.fn) {
          // Chỉ file thật sự định nghĩa hàm đó (hoặc class có route khai báo bằng annotation, Dart `Api().router`).
          const defines = byPath.get(target)?.nodes.some((n) => n.qualifiedName === mount.fn && (n.kind === 'function' || n.kind === 'method' || n.kind === 'class'));
          if (!defines) continue;
        } else if (target === unit.path) continue;
        const k = key(target, mount.fn);
        if (parents.has(k)) continue;
        parents.set(k, { from: key(unit.path, mount.within), fromFile: unit.path, prefix: mount.prefix });
      }
    }
  }
  if (parents.size === 0) return { units: [...units], renamed: allRenamed };

  const parentOf = (k: string, file: string) => parents.get(k) ?? (k !== file ? parents.get(file) : undefined);
  const fullPrefix = (file: string, fn: string | undefined): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let at = key(file, fn);
    let cur = parentOf(at, file);
    while (cur && !seen.has(at)) {
      seen.add(at);
      parts.unshift(cur.prefix);
      at = cur.from;
      cur = parentOf(at, cur.fromFile);
    }
    return joinRoutePath(...parts);
  };

  const out = units.map((unit) => {
    if (![...parents.keys()].some((k) => k === unit.path || k.startsWith(`${unit.path}#`))) return unit;
    const qnById = new Map(unit.nodes.map((n) => [n.id, n.qualifiedName]));
    const renamed = new Map<string, string>();
    const used = new Set(unit.nodes.map((n) => n.id));
    const nodes: CodeNode[] = unit.nodes.map((n) => {
      if (n.kind !== 'route') return n;
      // Hậu tố `~2` (trùng tên trong file) không phải một phần đường dẫn.
      const m = HTTP_ROUTE.exec(n.qualifiedName.replace(/~\d+$/, ''));
      if (!m) return n;
      const prefix = fullPrefix(unit.path, n.parentId ? qnById.get(n.parentId) : undefined);
      if (prefix === '/') return n;
      const base = `${m[1]} ${joinRoutePath(prefix, m[2])}`;
      let qualifiedName = base;
      for (let i = 2; used.has(symbolId('route', n.file, qualifiedName)); i++) qualifiedName = `${base}~${i}`;
      const id = symbolId('route', n.file, qualifiedName);
      used.add(id);
      renamed.set(n.id, id);
      return { ...n, id, name: qualifiedName, qualifiedName };
    });
    // Route giữ tên cũ còn hậu tố `~n` mà nay không còn trùng: bỏ hậu tố.
    for (let i = 0; i < nodes.length && renamed.size > 0; i++) {
      const n = nodes[i];
      if (!n || n.kind !== 'route' || renamed.has(n.id) || !/~\d+$/.test(n.qualifiedName)) continue;
      const qualifiedName = n.qualifiedName.replace(/~\d+$/, '');
      const id = symbolId('route', n.file, qualifiedName);
      if (used.has(id) && ![...renamed.keys()].includes(id)) continue;
      if (nodes.some((m) => m.id === id)) continue;
      used.add(id);
      renamed.set(n.id, id);
      nodes[i] = { ...n, id, name: qualifiedName, qualifiedName };
    }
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
