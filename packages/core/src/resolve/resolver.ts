import { posix } from 'node:path';
import { fileId, type CodeEdge, type CodeNode, type Confidence, type EdgeKind } from '../model.js';
import type { FileFacts, ImportFact, Ref, RefFact, TableDefFact } from '../parse/facts.js';
import { PyModuleResolver, TsModuleResolver, type TsPathConfig } from './modules.js';
import { applyRouteMounts } from './mounts.js';
import { matchOutbound } from './outbound.js';
import { FILE_IMPORT_LANGUAGES, PACKAGE_LANGUAGES, PackageIndex } from './packages.js';

/**
 * Nối liên kết giữa các node theo thứ tự trong plan:
 *   cùng file -> import -> kiểu của biến -> class cha -> (cuối cùng) đoán theo tên.
 * Đoán theo tên chỉ khi: không biết gì về đối tượng nhận lời gọi, cả repo có ĐÚNG MỘT ứng viên cùng ngôn ngữ,
 * và tên không phổ biến. Cạnh đoán được đánh dấu `inferred`. Thiếu liên kết tốt hơn nối sai.
 *
 * Mọi tra cứu dùng Map; không quét lại toàn bộ node cho mỗi file.
 */

export interface FileUnit {
  path: string;
  /** Nhóm ngôn ngữ để không đoán chéo (ts gọi nhầm sang py). */
  language: string;
  nodes: CodeNode[];
  facts: FileFacts;
}

export interface ResolveOptions {
  tsConfigFor?: (file: string) => TsPathConfig | undefined;
  /** File đánh dấu gốc Python (pyproject.toml, setup.py, ...), đường dẫn tương đối. */
  pyRootMarkers?: readonly string[];
  /** Thư mục gốc từng service/package (`''` = gốc repo): đoán theo tên chỉ trong cùng service. */
  serviceRoots?: readonly string[];
}

export interface ResolveResult {
  /** Node bảng DB mới tạo. */
  tables: CodeNode[];
  edges: CodeEdge[];
  /** Unit sau khi ghép tiền tố route (mount); dùng node của chúng thay cho node gốc. */
  units: FileUnit[];
  /** Id route cũ -> id mới sau khi ghép tiền tố, để đổi theo cạnh adapter đã tạo. */
  renamed: Map<string, string>;
}

/** Tên quá phổ biến để đoán: thà bỏ sót còn hơn nối sai. */
export const COMMON_NAMES = new Set([
  'get', 'set', 'save', 'map', 'find', 'filter', 'update', 'delete', 'remove', 'add', 'create', 'list', 'run', 'start',
  'stop', 'init', 'load', 'render', 'handle', 'process', 'parse', 'format', 'call', 'apply', 'bind', 'push', 'pop',
  'shift', 'unshift', 'then', 'catch', 'finally', 'log', 'error', 'info', 'warn', 'debug', 'trace', 'send', 'emit', 'on',
  'off', 'once', 'use', 'close', 'open', 'read', 'write', 'toString', 'valueOf', 'toJSON', 'json', 'text', 'keys',
  'values', 'items', 'entries', 'append', 'extend', 'insert', 'join', 'split', 'replace', 'test', 'exec', 'next',
  'reset', 'clear', 'has', 'count', 'size', 'length', 'query', 'fetch', 'request', 'execute', 'commit', 'rollback',
  'validate', 'setup', 'main', 'default', 'constructor', '__init__', 'copy', 'clone', 'equals', 'compare', 'sort',
  'reverse', 'slice', 'splice', 'concat', 'includes', 'indexOf', 'forEach', 'reduce', 'some', 'every', 'flat',
  'flatMap', 'all', 'any', 'first', 'last', 'one', 'by', 'to', 'from', 'of', 'is', 'do', 'go', 'fn', 'cb', 'done',
  'resolve', 'reject', 'wait', 'sleep', 'match', 'search', 'build', 'make', 'new', 'value', 'data', 'result',
  'response', 'handler', 'callback', 'listener', 'subscribe', 'unsubscribe', 'dispatch', 'notify', 'connect',
  'disconnect', 'register', 'unregister', 'check', 'verify', 'transform', 'convert', 'encode', 'decode', 'serialize',
  'deserialize', 'dump', 'dumps', 'loads', 'strip', 'lower', 'upper', 'pipe', 'select', 'where', 'order', 'group',
  'limit', 'offset', 'merge', 'assign', 'freeze', 'status', 'end', 'cancel', 'abort', 'flush', 'refresh', 'reload',
  'show', 'hide', 'toggle', 'enable', 'disable', 'mount', 'unmount', 'destroy', 'dispose', 'cleanup', 'teardown',
  'setUp', 'tearDown', 'setState', 'forceUpdate', 'createElement', 'useState', 'useEffect', 'invoke', 'wrap',
  'unwrap', 'post', 'put', 'patch', 'head', 'options', 'store', 'fill', 'pick', 'omit', 'tap', 'sum', 'min', 'max',
  'item', 'node', 'key', 'id', 'name', 'type', 'path', 'url', 'scalar', 'cursor', 'session',
  'finish', 'release', 'listen', 'expect', 'acquire', 'retry', 'track', 'record', 'publish', 'consume', 'ack', 'nack',
  // Prisma client / ORM: method sinh tự động, trùng tên ở mọi model.
  'findMany', 'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'createMany', 'createManyAndReturn',
  'updateMany', 'deleteMany', 'upsert', 'aggregate', 'groupBy', '$transaction', 'transaction',
]);

type Target =
  | { kind: 'symbol'; node: CodeNode }
  /** Tiền tố tên đầy đủ (object literal `orderController` mà không có node riêng). */
  | { kind: 'prefix'; file: string; qn: string }
  | { kind: 'module'; file: string }
  /** Một hoặc nhiều package (Go, Java, C#...): `qn` là phần tên đã đi qua (namespace con, class lồng). */
  | { kind: 'package'; language: string; pkgs: string[]; qn: string }
  /** Đã biết là thứ ngoài repo hoặc không có node (biến, thư viện): dừng, không đoán. */
  | { kind: 'opaque' };

interface Resolved {
  node: CodeNode;
  confidence: Confidence;
}

const MAX_DEPTH = 12;

/** Tên method xử lý request trong class view (Django, DRF, Rails/Laravel-like controller một action). */
const REQUEST_METHODS = new Set([
  'get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'dispatch',
  'list', 'create', 'retrieve', 'update', 'partial_update', 'destroy',
  'get_queryset', 'get_object', 'perform_create', 'perform_update', 'perform_destroy',
  'handle', '__call__', '__invoke',
]);

export function resolveRepo(units: readonly FileUnit[], options: ResolveOptions = {}): ResolveResult {
  const ts = new TsModuleResolver(new Set(units.map((u) => u.path)), options.tsConfigFor ?? (() => undefined));
  const py = new PyModuleResolver(units.filter((u) => u.language === 'python').map((u) => u.path), options.pyRootMarkers ?? []);
  const pkg = new PackageIndex(units);
  const mounted = applyRouteMounts(units, (u, source) => {
    if (PACKAGE_LANGUAGES.has(u.language) && !FILE_IMPORT_LANGUAGES.has(u.language)) {
      return source === undefined ? pkg.filesOf(u.language, [u.facts.package ?? '']) : pkg.filesOf(u.language, pkg.packagesFor(u.language, source));
    }
    // Dart (gói toàn cục ''): mount tới hàm/class cùng ngôn ngữ ở bất kỳ file nào; bước ghép lọc theo tên hàm.
    if (source === undefined) return FILE_IMPORT_LANGUAGES.has(u.language) ? pkg.filesOf(u.language, [u.facts.package ?? '']) : [];
    const file = FILE_IMPORT_LANGUAGES.has(u.language) ? pkg.resolveFile(u.language, u.path, source) : u.language === 'python' ? py.resolve(u.path, source) : ts.resolve(u.path, source);
    return file ? [file] : [];
  });
  const result = new Resolver(mounted.units, options).run();
  return { ...result, units: mounted.units, renamed: mounted.renamed };
}

/** Bảng theo tên rồi theo service: tra từ một file thì ưu tiên service của file, nếu cả repo chỉ có một thì dùng nó. */
class ServiceMap {
  private readonly map = new Map<string, Map<string, CodeNode>>();
  private readonly order: CodeNode[] = [];

  constructor(private readonly serviceOf: (file: string) => string) {}

  own(key: string, file: string): CodeNode | undefined {
    return this.map.get(key)?.get(this.serviceOf(file));
  }

  get(key: string, file: string): CodeNode | undefined {
    const m = this.map.get(key);
    if (!m) return undefined;
    const own = m.get(this.serviceOf(file));
    if (own) return own;
    // Nhiều service cùng có bảng này mà file gọi không thuộc service nào trong số đó: không đoán.
    return m.size === 1 ? m.values().next().value : undefined;
  }

  set(key: string, file: string, node: CodeNode): void {
    const m = this.map.get(key) ?? new Map<string, CodeNode>();
    m.set(this.serviceOf(file), node);
    this.map.set(key, m);
    if (!this.order.includes(node)) this.order.push(node);
  }

  all(): CodeNode[] {
    return this.order;
  }
}

class Resolver {
  private readonly units = new Map<string, FileUnit>();
  private readonly symbols = new Map<string, Map<string, CodeNode>>();
  private readonly prefixes = new Map<string, Set<string>>();
  private readonly nodeById = new Map<string, CodeNode>();
  private readonly importsByLocal = new Map<string, Map<string, ImportFact>>();
  private readonly wildcardImports = new Map<string, ImportFact[]>();
  /** language -> tên -> node (function cấp file) */
  private readonly functionsByName = new Map<string, Map<string, CodeNode[]>>();
  /** language -> tên -> node (method) */
  private readonly methodsByName = new Map<string, Map<string, CodeNode[]>>();
  private readonly basesCache = new Map<string, CodeNode[]>();
  private readonly extendsRefs = new Map<string, RefFact[]>();
  private readonly ts: TsModuleResolver;
  private readonly py: PyModuleResolver;
  private readonly edges = new Map<string, CodeEdge>();
  private readonly pkg: PackageIndex;

  /** Gốc service dài nhất trước: file thuộc service có gốc là tiền tố dài nhất của đường dẫn. */
  private readonly serviceRoots: string[];
  private readonly serviceCache = new Map<string, string>();

  private serviceOf(file: string): string {
    const cached = this.serviceCache.get(file);
    if (cached !== undefined) return cached;
    const root = this.serviceRoots.find((r) => r === '' || file.startsWith(`${r}/`)) ?? '';
    this.serviceCache.set(file, root);
    return root;
  }

  constructor(units: readonly FileUnit[], options: ResolveOptions) {
    this.serviceRoots = [...(options.serviceRoots ?? [])].sort((a, b) => b.length - a.length);
    const files = new Set<string>();
    const pyFiles: string[] = [];
    for (const u of units) {
      this.units.set(u.path, u);
      files.add(u.path);
      if (u.language === 'python') pyFiles.push(u.path);
      const bySymbol = new Map<string, CodeNode>();
      const prefixes = new Set<string>();
      for (const n of u.nodes) {
        this.nodeById.set(n.id, n);
        if (n.kind === 'file' || n.kind === 'folder') continue;
        if (n.kind !== 'route' && !bySymbol.has(n.qualifiedName)) bySymbol.set(n.qualifiedName, n);
        const parts = n.qualifiedName.split('.');
        for (let i = 1; i < parts.length; i++) prefixes.add(parts.slice(0, i).join('.'));
        if (n.kind === 'function' || n.kind === 'method') {
          const index = n.kind === 'function' && !n.qualifiedName.includes('.') ? this.functionsByName : this.methodsByName;
          const byLang = index.get(u.language) ?? new Map<string, CodeNode[]>();
          index.set(u.language, byLang);
          const list = byLang.get(n.name) ?? [];
          list.push(n);
          byLang.set(n.name, list);
        }
      }
      this.symbols.set(u.path, bySymbol);
      this.prefixes.set(u.path, prefixes);
      const locals = new Map<string, ImportFact>();
      const wild: ImportFact[] = [];
      for (const imp of u.facts.imports) {
        if (imp.local === '*') wild.push(imp);
        else if (imp.local !== '' && !locals.has(imp.local)) locals.set(imp.local, imp);
      }
      this.importsByLocal.set(u.path, locals);
      this.wildcardImports.set(u.path, wild);
      for (const r of u.facts.refs) {
        if (r.role !== 'extends') continue;
        const list = this.extendsRefs.get(r.from) ?? [];
        list.push(r);
        this.extendsRefs.set(r.from, list);
      }
    }
    this.ts = new TsModuleResolver(files, options.tsConfigFor ?? (() => undefined));
    this.py = new PyModuleResolver(pyFiles, options.pyRootMarkers ?? []);
    this.pkg = new PackageIndex(units);
  }

  run(): Pick<ResolveResult, 'tables' | 'edges'> {
    // 1. Phụ thuộc file -> file.
    for (const u of this.units.values()) {
      for (const imp of u.facts.imports) {
        for (const target of this.importedFiles(u, imp)) {
          if (target !== u.path) this.addEdge(fileId(u.path), fileId(target), 'imports', 'certain', u.path, imp.line);
        }
      }
    }
    // 2. Tham chiếu: lời gọi, handler, kế thừa, decorator.
    for (const u of this.units.values()) {
      for (const fact of u.facts.refs) this.linkRef(u, fact);
    }
    // 3. Lời gọi giữa các service: HTTP client -> route, gửi message -> điểm vào tiêu thụ (luôn inferred).
    const routes = [...this.nodeById.values()].filter((n) => n.kind === 'route');
    const outbound = [...this.units.values()].flatMap((u) => (u.facts.outbound ?? []).map((f) => ({ f, file: u.path })));
    const fileOf = new Map(outbound.map((o) => [o.f, o.file]));
    for (const [fact, route] of matchOutbound(outbound.map((o) => o.f), routes)) {
      if (fact.from === route.id) continue;
      const kind = this.nodeById.get(fact.from)?.isTest ? 'tests' : 'calls';
      this.addEdge(fact.from, route.id, kind, 'inferred', fileOf.get(fact) ?? route.file, fact.line);
    }
    // 4. Bảng DB.
    const tables = this.buildTables();
    return { tables, edges: [...this.edges.values()] };
  }

  // ---------- module ----------

  private resolveModule(unit: FileUnit, source: string): string | undefined {
    if (FILE_IMPORT_LANGUAGES.has(unit.language)) return this.pkg.resolveFile(unit.language, unit.path, source);
    if (PACKAGE_LANGUAGES.has(unit.language)) return undefined;
    return unit.language === 'python' ? this.py.resolve(unit.path, source) : this.ts.resolve(unit.path, source);
  }

  /** Nhiều nhất bấy nhiêu cạnh import tới các file của một package (Go import cả thư mục). */
  private static readonly MAX_PACKAGE_FILE_EDGES = 30;

  /** File mà một import phụ thuộc vào. Ngôn ngữ theo package: file định nghĩa tên được import, hoặc các file của package. */
  private importedFiles(unit: FileUnit, imp: ImportFact): string[] {
    if (!PACKAGE_LANGUAGES.has(unit.language) || FILE_IMPORT_LANGUAGES.has(unit.language)) {
      const target = this.resolveModule(unit, imp.source);
      return target ? [target] : [];
    }
    // `using A.B;` / `import a.b.*;` mở cả namespace: không phải phụ thuộc vào từng file trong đó.
    if (imp.local === '*') return [];
    const t = this.resolveImport(unit.path, imp, 0);
    if (t?.kind === 'symbol') return [t.node.file];
    if (t?.kind === 'package') {
      const files = t.qn === '' ? this.pkg.filesOf(t.language, t.pkgs) : this.pkg.lookup(t.language, t.pkgs, t.qn).nodes.map((n) => n.file);
      return [...new Set(files)].slice(0, Resolver.MAX_PACKAGE_FILE_EDGES);
    }
    return [];
  }

  /** Bước `p` bên trong package: một node duy nhất -> symbol; tiền tố -> package; trùng nhiều nơi -> không biết. */
  private packageStep(language: string, pkgs: string[], qn: string, p: string): Target | undefined {
    const next = qn ? `${qn}.${p}` : p;
    const { nodes, prefix } = this.pkg.lookup(language, pkgs, next);
    const node = nodes.length === 1 ? nodes[0] : nodes.find((n) => n.kind === 'class' && nodes.every((m) => m === n || m.parentId === n.id));
    if (node) return { kind: 'symbol', node };
    if (nodes.length === 0 && prefix) return { kind: 'package', language, pkgs, qn: next };
    // Module/package con: `crate::orders` -> package crate.orders.
    if (nodes.length === 0 && qn === '') {
      const sub = this.pkg.subPackages(language, pkgs, p);
      if (sub.length > 0) return { kind: 'package', language, pkgs: sub, qn: '' };
    }
    return undefined;
  }

  private packagePath(language: string, pkgs: string[], dotted: string): Target | undefined {
    let cur: Target | undefined = { kind: 'package', language, pkgs, qn: '' };
    for (const p of dotted.split('.')) {
      if (cur?.kind !== 'package') return cur?.kind === 'symbol' ? this.applyPath(cur, [p]) : undefined;
      cur = this.packageStep(language, cur.pkgs, cur.qn, p);
    }
    return cur;
  }

  // ---------- tên trong phạm vi file ----------

  private symbolIn(file: string, qn: string): Target | undefined {
    const node = this.symbols.get(file)?.get(qn);
    if (node) return { kind: 'symbol', node };
    if (this.prefixes.get(file)?.has(qn)) return { kind: 'prefix', file, qn };
    return undefined;
  }

  /** Tên trần trong phạm vi file: symbol cùng file, rồi import. */
  private resolveName(file: string, name: string, depth: number): Target | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const local = this.symbolIn(file, name);
    const self = this.units.get(file);
    const byPackage = !!self && PACKAGE_LANGUAGES.has(self.language);
    // Ngôn ngữ theo package: `Service` chỉ là tiền tố ở file này (method `Service.Cancel`) thì struct nằm ở file khác.
    if (local && !(byPackage && local.kind === 'prefix')) return local;
    const imp = this.importsByLocal.get(file)?.get(name);
    if (imp) return this.resolveImport(file, imp, depth + 1) ?? { kind: 'opaque' };
    if (self && byPackage) {
      const same = this.packageStep(self.language, this.pkg.scopeOf(self.language, self.facts.package), '', name);
      if (same) return same;
      if (local) return local;
      if (!FILE_IMPORT_LANGUAGES.has(self.language)) {
        const wild = (this.wildcardImports.get(file) ?? []).flatMap((w) => this.pkg.packagesFor(self.language, w.source));
        return wild.length > 0 ? this.packageStep(self.language, wild, '', name) : undefined;
      }
    }
    for (const w of this.wildcardImports.get(file) ?? []) {
      const unit = this.units.get(file);
      const target = unit ? this.resolveModule(unit, w.source) : undefined;
      if (!target) continue;
      const hit = this.resolveExport(target, name, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }

  private resolveImport(file: string, imp: ImportFact, depth: number): Target | undefined {
    const unit = this.units.get(file);
    if (!unit) return undefined;
    if (PACKAGE_LANGUAGES.has(unit.language) && !FILE_IMPORT_LANGUAGES.has(unit.language)) {
      const lang = unit.language;
      const pkgs = this.pkg.packagesFor(lang, imp.source);
      if (imp.imported === '*') return pkgs.length > 0 ? { kind: 'package', language: lang, pkgs, qn: '' } : { kind: 'opaque' };
      const hit = pkgs.length > 0 ? this.packagePath(lang, pkgs, imp.imported) : undefined;
      if (hit) return hit;
      // Rust `use crate::orders;` / Java import một package con: tên được import là package.
      const sub = this.pkg.packagesFor(lang, `${imp.source}.${imp.imported}`);
      return sub.length > 0 ? { kind: 'package', language: lang, pkgs: sub, qn: '' } : { kind: 'opaque' };
    }
    const target = this.resolveModule(unit, imp.source);
    if (!target) return { kind: 'opaque' };
    if (imp.imported === '*') return { kind: 'module', file: target };
    if (imp.imported === 'default') return this.resolveExport(target, 'default', depth) ?? { kind: 'module', file: target };
    const hit = this.resolveExport(target, imp.imported, depth);
    if (hit) return hit;
    // Python: `from pkg import mod` với mod là module con.
    if (unit.language === 'python') {
      const sub = this.py.resolve(file, `${imp.source}${imp.source.endsWith('.') ? '' : '.'}${imp.imported}`);
      if (sub) return { kind: 'module', file: sub };
    }
    return { kind: 'opaque' };
  }

  /** Tên được export từ file. */
  private resolveExport(file: string, name: string, depth: number): Target | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const unit = this.units.get(file);
    if (!unit) return undefined;
    const exp = unit.facts.exports.find((e) => e.exported === name);
    if (exp) {
      if (exp.local === 'default' && name === 'default') return this.symbolIn(file, 'default');
      return this.resolveName(file, exp.local, depth + 1);
    }
    if (name !== 'default') {
      const direct = this.symbolIn(file, name);
      if (direct) return direct;
    }
    for (const re of unit.facts.reExports) {
      if (re.exported !== name && re.exported !== '*') continue;
      const target = this.resolveModule(unit, re.source);
      if (!target) continue;
      if (re.imported === '*' && re.exported === name) return { kind: 'module', file: target };
      const hit = this.resolveExport(target, re.imported === '*' ? name : re.imported, depth + 1);
      if (hit) return hit;
    }
    // Python: tên import lại (re-export qua __init__.py).
    if (unit.language === 'python') {
      const imp = this.importsByLocal.get(file)?.get(name);
      if (imp) return this.resolveImport(file, imp, depth + 1);
    }
    return undefined;
  }

  // ---------- đi theo đường dẫn a.b.c ----------

  private applyPath(start: Target, path: readonly string[], depth = 0): Target | undefined {
    let cur: Target | undefined = start;
    for (let i = 0; i < path.length && cur; i++) {
      const p = path[i];
      if (p === undefined) return undefined;
      switch (cur.kind) {
        case 'opaque':
          return cur;
        case 'module':
          cur = this.resolveExport(cur.file, p, depth + 1);
          break;
        case 'package':
          cur = this.packageStep(cur.language, cur.pkgs, cur.qn, p);
          break;
        case 'prefix':
          cur = this.symbolIn(cur.file, `${cur.qn}.${p}`);
          break;
        case 'symbol': {
          const n: CodeNode = cur.node;
          const nested = this.symbolIn(n.file, `${n.qualifiedName}.${p}`);
          if (nested) cur = nested;
          else if (n.kind === 'class') {
            const m = this.methodInClass(n, p);
            cur = m ? { kind: 'symbol', node: m } : undefined;
          } else cur = undefined;
          break;
        }
      }
    }
    return cur;
  }

  /** Method `name` trong class hoặc các class cha (có chống vòng). */
  private methodInClass(cls: CodeNode, name: string, seen = new Set<string>()): CodeNode | undefined {
    if (seen.has(cls.id) || seen.size > MAX_DEPTH) return undefined;
    seen.add(cls.id);
    const own = this.symbols.get(cls.file)?.get(`${cls.qualifiedName}.${name}`);
    if (own && (own.kind === 'method' || own.kind === 'function')) return own;
    // Go method, Rust impl, C# partial, class Ruby mở lại: method nằm ở file khác cùng package.
    const unit = this.units.get(cls.file);
    if (unit && PACKAGE_LANGUAGES.has(unit.language)) {
      const own = unit.facts.package ?? '';
      // Rust: `impl X` có thể nằm ở bất kỳ module nào của crate.
      const scope = unit.language === 'rust' ? this.pkg.packagesUnder('rust', /^(.*?)crate(?=\.|$)/.exec(own)?.[0] ?? own) : [own];
      const found = this.pkg.lookup(unit.language, scope, `${cls.qualifiedName}.${name}`).nodes.filter((n) => n.kind === 'method' || n.kind === 'function');
      if (found.length === 1) return found[0];
    }
    for (const base of this.basesOf(cls)) {
      const hit = this.methodInClass(base, name, seen);
      if (hit) return hit;
    }
    return undefined;
  }

  private basesOf(cls: CodeNode): CodeNode[] {
    const cached = this.basesCache.get(cls.id);
    if (cached) return cached;
    this.basesCache.set(cls.id, []); // chống vòng trong lúc tính
    const out: CodeNode[] = [];
    for (const r of this.extendsRefs.get(cls.id) ?? []) {
      const t = this.resolveRefTarget(cls.file, cls.id, r.ref);
      if (t?.kind === 'symbol' && t.node.kind === 'class' && t.node.id !== cls.id) out.push(t.node);
    }
    this.basesCache.set(cls.id, out);
    return out;
  }

  private enclosingClass(nodeId: string): CodeNode | undefined {
    let cur = this.nodeById.get(nodeId);
    for (let i = 0; cur && i < 20; i++) {
      if (cur.kind === 'class') return cur;
      cur = cur.parentId ? this.nodeById.get(cur.parentId) : undefined;
    }
    return undefined;
  }

  /**
   * Phân giải chắc chắn (không đoán). Trả về:
   * - Target khi tìm được (symbol/prefix/module) hoặc biết là ngoài repo (opaque);
   * - undefined khi không biết gì về đối tượng (được phép đoán ở bước sau).
   */
  private resolveRefTarget(file: string, fromId: string, ref: Ref): Target | undefined {
    const { head, path } = ref;
    switch (head.type) {
      case 'global':
        return { kind: 'opaque' };
      case 'local':
        return undefined;
      case 'unknown':
        return undefined;
      case 'file': {
        const target = head.candidates.find((c) => this.units.has(c));
        if (!target) return { kind: 'opaque' };
        return this.applyPath({ kind: 'module', file: target }, path) ?? { kind: 'opaque' };
      }
      case 'name': {
        // Python `import a.b.c`: nuốt dần đường dẫn để tìm module dài nhất.
        const imp = this.importsByLocal.get(file)?.get(head.name);
        if (imp?.dottedRoot) {
          const unit = this.units.get(file);
          const parts = imp.source.split('.');
          for (let take = Math.min(path.length, parts.length - 1); take >= 0; take--) {
            if (path.slice(0, take).join('.') !== parts.slice(1, take + 1).join('.')) continue;
            const mod = unit ? this.py.resolve(file, [head.name, ...path.slice(0, take)].join('.')) : undefined;
            if (mod) return this.applyPath({ kind: 'module', file: mod }, path.slice(take)) ?? { kind: 'opaque' };
          }
          return { kind: 'opaque' };
        }
        const start = this.resolveName(file, head.name, 0);
        if (!start) {
          // Ngôn ngữ theo package: tên kiểu viết hoa không có trong repo là thư viện ngoài (WebApplication, Strings...).
          const lang = this.units.get(file)?.language;
          return lang && PACKAGE_LANGUAGES.has(lang) && /^[A-Z]/.test(head.name) && lang !== 'go' ? { kind: 'opaque' } : undefined;
        }
        return this.applyPath(start, path) ?? (start.kind === 'opaque' ? start : { kind: 'opaque' });
      }
      case 'typed': {
        const [first, ...rest] = head.typeName.split('.');
        if (!first) return { kind: 'opaque' };
        const typeTarget = this.applyPath(this.resolveName(file, first, 0) ?? { kind: 'opaque' }, rest);
        if (!typeTarget || typeTarget.kind !== 'symbol' || typeTarget.node.kind !== 'class') return { kind: 'opaque' };
        if (path.length === 0) return typeTarget;
        const [method, ...more] = path;
        const m = method ? this.methodInClass(typeTarget.node, method) : undefined;
        if (!m) return { kind: 'opaque' };
        return more.length === 0 ? { kind: 'symbol', node: m } : { kind: 'opaque' };
      }
      case 'this': {
        const cls = this.enclosingClass(fromId);
        if (!cls) return path.length >= 2 ? undefined : { kind: 'opaque' };
        const [method, ...more] = path;
        if (!method) return { kind: 'symbol', node: cls };
        const m = this.methodInClass(cls, method);
        if (m && more.length === 0) return { kind: 'symbol', node: m };
        // this.field.x(): không biết kiểu field -> được đoán; this.x() không có trong họ class -> dừng.
        return more.length > 0 ? undefined : { kind: 'opaque' };
      }
      case 'super': {
        const cls = this.enclosingClass(fromId);
        if (!cls) return { kind: 'opaque' };
        const [method] = path;
        for (const base of this.basesOf(cls)) {
          if (!method) return this.constructorOf(base);
          const m = this.methodInClass(base, method);
          if (m) return { kind: 'symbol', node: m };
        }
        return { kind: 'opaque' };
      }
    }
  }

  private constructorOf(cls: CodeNode): Target {
    let ctor = this.symbols.get(cls.file)?.get(`${cls.qualifiedName}.constructor`) ?? this.symbols.get(cls.file)?.get(`${cls.qualifiedName}.__init__`);
    // C++ `A::A() {}` ở file .cpp, class ở header: tìm trong cùng package (không đi lên class cha).
    const unit = this.units.get(cls.file);
    if (!ctor && unit && PACKAGE_LANGUAGES.has(unit.language)) {
      const found = this.pkg.lookup(unit.language, [unit.facts.package ?? ''], `${cls.qualifiedName}.constructor`).nodes.filter((n) => n.kind === 'method');
      if (found.length === 1) ctor = found[0];
    }
    return { kind: 'symbol', node: ctor ?? cls };
  }

  /** Bước cuối: đoán theo tên khi không biết gì về đối tượng. */
  private infer(unit: FileUnit, ref: Ref, fromTest = true): CodeNode | undefined {
    const name = ref.path.length > 0 ? ref.path[ref.path.length - 1] : ref.head.type === 'name' ? ref.head.name : undefined;
    const camel = name ? name.charAt(0).toLowerCase() + name.slice(1) : '';
    if (!name || name.length < 3 || COMMON_NAMES.has(name) || COMMON_NAMES.has(camel) || name.startsWith('__')) return undefined;
    const index = ref.path.length > 0 ? this.methodsByName : this.functionsByName;
    // Code chạy thật không gọi vào code test: bỏ ứng viên trong file test khi nơi gọi không phải test.
    // Monorepo: không đoán sang service khác (trùng tên `finish`, `createMany` giữa các service là chuyện thường).
    const service = this.serviceOf(unit.path);
    const candidates = index.get(unit.language)?.get(name)?.filter((n) => (fromTest || !n.isTest) && this.serviceOf(n.file) === service);
    if (!candidates || candidates.length !== 1) return undefined;
    // Lời gọi trần chưa khai báo: chỉ đoán khi tên không bị trùng với method ở đâu đó.
    if (ref.path.length === 0 && (this.methodsByName.get(unit.language)?.get(name)?.length ?? 0) > 0) return undefined;
    return candidates[0];
  }

  private resolveRef(unit: FileUnit, fact: RefFact): Resolved | undefined {
    const target = this.resolveRefTarget(unit.path, fact.from, fact.ref);
    if (target?.kind === 'symbol') {
      let node = target.node;
      const constructs = fact.role === 'new' || (fact.role === 'call' && unit.language === 'python');
      if (node.kind === 'class' && constructs) {
        const ctor = this.constructorOf(node);
        if (ctor.kind === 'symbol') node = ctor.node;
      }
      return { node, confidence: 'certain' };
    }
    if (target) return undefined;
    // Chỉ đoán cho lời gọi thật sự, không đoán cho callback/kế thừa/decorator.
    if (fact.role !== 'call' && fact.role !== 'handler' && fact.role !== 'jsx' && fact.role !== 'new') return undefined;
    const guess = this.infer(unit, fact.ref, this.nodeById.get(fact.from)?.isTest ?? false);
    return guess ? { node: guess, confidence: 'inferred' } : undefined;
  }

  /** Method nhận request của class view: get/post/... (Django View), list/create/... (DRF ViewSet), handle/__call__. */
  private requestMethodsOf(cls: CodeNode): CodeNode[] {
    const out: CodeNode[] = [];
    for (const n of this.symbols.get(cls.file)?.values() ?? []) {
      if (n.kind !== 'method' || n.parentId !== cls.id) continue;
      if (REQUEST_METHODS.has(n.name)) out.push(n);
    }
    return out;
  }

  private linkRef(unit: FileUnit, fact: RefFact): void {
    const resolved = this.resolveRef(unit, fact);
    if (!resolved) return;
    const { node, confidence } = resolved;
    if (node.id === fact.from) return; // đệ quy trực tiếp: bỏ cạnh tự trỏ
    const fromNode = this.nodeById.get(fact.from);
    let kind: EdgeKind;
    switch (fact.role) {
      case 'handler':
        if (node.kind === 'class') {
          // Class-based view / ViewSet / controller: route được xử lý bởi các method nhận request của class.
          for (const m of this.requestMethodsOf(node)) this.addEdge(fact.from, m.id, 'handles', confidence, unit.path, fact.line);
          return;
        }
        if (node.kind !== 'function' && node.kind !== 'method') return;
        kind = 'handles';
        break;
      case 'middleware':
      case 'decorator':
        if (node.kind !== 'function' && node.kind !== 'method' && node.kind !== 'class') return;
        kind = 'uses';
        break;
      case 'extends':
        if (node.kind !== 'class') return;
        kind = 'uses';
        break;
      case 'callback':
        if (node.kind !== 'function' && node.kind !== 'method') return;
        kind = fromNode?.isTest ? 'tests' : 'calls';
        break;
      default:
        if (node.kind === 'route' || node.kind === 'table') return;
        kind = fromNode?.isTest ? 'tests' : 'calls';
    }
    this.addEdge(fact.from, node.id, kind, confidence, unit.path, fact.line);
  }

  // ---------- bảng DB ----------

  private buildTables(): CodeNode[] {
    const priority: Record<TableDefFact['source'], number> = { prisma: 0, orm: 1, sql: 2 };
    const defs: { def: TableDefFact; file: string }[] = [];
    for (const u of this.units.values()) for (const def of u.facts.tables) defs.push({ def, file: u.path });
    defs.sort((a, b) => priority[a.def.source] - priority[b.def.source] || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

    // Bảng trùng tên ở nhiều service (mỗi service một DB) là các bảng khác nhau: lưu theo tên rồi theo service.
    const definedIn = new Map<string, Set<string>>();
    for (const { def, file } of defs) {
      const k = def.name.toLowerCase();
      const set = definedIn.get(k) ?? new Set<string>();
      set.add(this.serviceOf(file));
      definedIn.set(k, set);
    }
    const tables = new ServiceMap(this.serviceOf.bind(this));
    const prismaAccessors = new ServiceMap(this.serviceOf.bind(this));
    const tableIdentity = (name: string, file: string): { id: string; qualifiedName: string } => {
      const service = this.serviceOf(file);
      if ((definedIn.get(name.toLowerCase())?.size ?? 0) <= 1) return { id: `table:${name}`, qualifiedName: name };
      return { id: `table:${name}@${service || '.'}`, qualifiedName: `${posix.basename(service) || '.'}/${name}` };
    };
    const byClass = new Map<string, CodeNode>();
    const byBinding = new Map<string, CodeNode>();
    for (const { def, file } of defs) {
      const key = def.name.toLowerCase();
      let node = tables.own(key, file);
      if (!node) {
        node = {
          ...tableIdentity(def.name, file),
          kind: 'table',
          name: def.name,
          file,
          startLine: def.startLine,
          endLine: def.endLine,
          parentId: fileId(file),
          isTest: false,
          ...(def.doc ? { doc: def.doc } : {}),
        };
        tables.set(key, file, node);
      }
      if (def.prismaModel) {
        const accessor = def.prismaModel.charAt(0).toLowerCase() + def.prismaModel.slice(1);
        if (!prismaAccessors.own(accessor, file)) prismaAccessors.set(accessor, file, node);
      }
      if (def.binding) byBinding.set(`${file}#${def.binding}`, node);
      if (def.classId) {
        byClass.set(def.classId, node);
        this.addEdge(def.classId, node.id, 'uses', 'certain', file, this.nodeById.get(def.classId)?.startLine ?? def.startLine);
      }
    }

    const aliases = new Map<string, { file: string; owner: string; entity: Ref; table?: string; line: number }>();
    for (const u of this.units.values()) {
      for (const a of u.facts.modelAliases ?? []) {
        aliases.set(`${a.owner}#${a.member ?? ''}`, { file: u.path, owner: a.owner, entity: a.entity, line: a.line ?? 1, ...(a.table ? { table: a.table } : {}) });
      }
    }
    const tableOfClass = (cls: CodeNode, member: string | undefined): CodeNode | undefined => {
      const direct = member === undefined ? byClass.get(cls.id) : undefined;
      if (direct) return direct;
      const alias = aliases.get(`${cls.id}#${member ?? ''}`);
      if (!alias) return undefined;
      const entity = this.resolveRefTarget(alias.file, alias.owner, alias.entity);
      const own = entity?.kind === 'symbol' && entity.node.kind === 'class' ? byClass.get(entity.node.id) : undefined;
      if (own || !alias.table) return own;
      // Model không khai báo bảng: bảng mặc định theo alias (EF Core: tên DbSet), tạo node tại chỗ khai báo alias.
      const key = alias.table.toLowerCase();
      let node = tables.get(key, alias.file);
      if (!node) {
        node = {
          ...tableIdentity(alias.table, alias.file),
          kind: 'table',
          name: alias.table,
          file: alias.file,
          startLine: alias.line,
          endLine: alias.line,
          parentId: fileId(alias.file),
          isTest: false,
          doc: 'Bảng mặc định theo DbSet (EF Core).',
        };
        tables.set(key, alias.file, node);
        if (entity?.kind === 'symbol') this.addEdge(entity.node.id, node.id, 'uses', 'certain', alias.file, alias.line);
      }
      return node;
    };

    for (const u of this.units.values()) {
      for (const access of u.facts.db) {
        let table: CodeNode | undefined;
        const t = access.target;
        if (t.type === 'table') table = tables.get(t.name.toLowerCase(), u.path);
        else if (t.type === 'prisma') table = prismaAccessors.get(t.accessor, u.path);
        else if (t.type === 'collection') {
          // Collection không có định nghĩa: node đặt tại nơi dùng đầu tiên (theo thứ tự file).
          const key = t.name.toLowerCase();
          table = tables.get(key, u.path);
          if (!table) {
            table = {
              ...tableIdentity(t.name, u.path),
              kind: 'table',
              name: t.name,
              file: u.path,
              startLine: access.line,
              endLine: access.line,
              parentId: fileId(u.path),
              isTest: false,
              doc: `Collection/bảng ${t.store}, nhận theo nơi dùng (không có định nghĩa schema trong repo).`,
            };
            tables.set(key, u.path, table);
          }
        } else {
          const target = this.resolveRefTarget(u.path, access.from, t.ref);
          if (target?.kind === 'symbol' && target.node.kind === 'class') table = tableOfClass(target.node, t.member);
          else if (t.ref.head.type === 'name' && t.ref.path.length === 0) {
            const binding = this.bindingOf(u.path, t.ref.head.name, 0);
            if (binding) table = byBinding.get(`${binding.file}#${binding.name}`);
          }
        }
        if (table) this.addEdge(access.from, table.id, access.access, 'certain', u.path, access.line);
      }
    }
    return tables.all();
  }

  /**
   * Biến cấp file mà một tên trỏ tới (qua import, export, re-export), không cần node:
   * dùng cho model/bảng khai báo bằng biến (Drizzle `pgTable`, Mongoose `model`).
   */
  private bindingOf(file: string, name: string, depth: number): { file: string; name: string } | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const unit = this.units.get(file);
    if (!unit) return undefined;
    if (unit.facts.tables.some((t) => t.binding === name)) return { file, name };
    const imp = this.importsByLocal.get(file)?.get(name);
    if (!imp || imp.imported === '*') return undefined;
    const target = this.resolveModule(unit, imp.source);
    return target ? this.exportBinding(target, imp.imported, depth + 1) : undefined;
  }

  private exportBinding(file: string, exported: string, depth: number): { file: string; name: string } | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const unit = this.units.get(file);
    if (!unit) return undefined;
    const local = unit.facts.exports.find((e) => e.exported === exported)?.local ?? exported;
    const direct = this.bindingOf(file, local, depth + 1);
    if (direct) return direct;
    for (const re of unit.facts.reExports) {
      if (re.exported !== exported && re.exported !== '*') continue;
      const target = this.resolveModule(unit, re.source);
      const hit = target ? this.exportBinding(target, re.imported === '*' ? exported : re.imported, depth + 1) : undefined;
      if (hit) return hit;
    }
    return undefined;
  }

  private addEdge(from: string, to: string, kind: EdgeKind, confidence: Confidence, file: string, line: number): void {
    const key = `${from}\u0000${to}\u0000${kind}`;
    const existing = this.edges.get(key);
    // Giữ bằng chứng chắc chắn và sớm nhất.
    if (existing && (existing.confidence === 'certain' || confidence === 'inferred')) return;
    this.edges.set(key, { from, to, kind, confidence, evidence: { file, line } });
  }
}
