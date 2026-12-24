import { namedChildren, startLineOf, endLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { docBefore, literalString, templatePath } from './common.js';
import type { OutboundFact, Ref, RefHead } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import { snakeCase } from './tsDb.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Dart / Flutter: class, mixin, extension, enum, hàm cấp file, method, constructor (kể cả `A.named`, `factory`),
 * `import`/`part` theo file (`package:app/x.dart` -> `lib/x.dart`).
 * Route: shelf_router (`router.get('/x', h)`, `mount`, `@Route.get`), dart_frog (`routes/**.dart` + `onRequest`).
 * DB: sqflite (`db.query('orders')`, SQL trong `rawQuery`), drift (`class Orders extends Table`), Floor (`@Entity`),
 * Firestore (`collection('x')`). Ra ngoài: package http (`http.get(Uri.parse(...))`), dio.
 */

const CHAIN = new Set(['selector', 'unconditional_assignable_selector', 'conditional_assignable_selector', 'assignable_selector', 'argument_part', 'cascade_section']);
const SHELF_VERBS: Record<string, string> = { get: 'GET', post: 'POST', put: 'PUT', delete: 'DELETE', patch: 'PATCH', head: 'HEAD', options: 'OPTIONS', all: 'ANY' };
const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head']);
const SQFLITE_READ = new Set(['query', 'queryCursor']);
const SQFLITE_WRITE = new Set(['insert', 'update', 'delete']);
const FIRESTORE_WRITE = new Set(['add', 'set', 'update', 'delete']);
const DRIFT_READ = new Set(['select', 'selectOnly']);
const DRIFT_WRITE = new Set(['into', 'update', 'delete']);
const FLOOR_WRITES = new Set(['insert', 'Insert', 'update', 'Update', 'delete', 'Delete']);
const URL_INTERP = /\$\{[^}]*\}|\$\w+/;

interface ClassCtx {
  id: string;
  qn: string;
  fields: Map<string, string>;
  members: Set<string>;
}

interface FnCtx {
  id: string;
  qn: string;
}

type Scope = Map<string, string | undefined>;

/** Phần tử của chuỗi gọi `a.b(c).d`: tên (`.b`) hoặc lời gọi (`(c)`). */
type Step = { kind: 'name'; name: string; node: SyntaxNode } | { kind: 'call'; args: SyntaxNode[]; node: SyntaxNode } | { kind: 'cascade'; node: SyntaxNode };

function unwrap(part: SyntaxNode): SyntaxNode {
  return part.type === 'selector' ? (namedChildren(part)[0] ?? part) : part;
}

function steps(parts: SyntaxNode[]): Step[] {
  const out: Step[] = [];
  for (const raw of parts) {
    const p = unwrap(raw);
    if (p.type === 'argument_part') {
      const args = namedChildren(p).find((c) => c.type === 'arguments');
      out.push({ kind: 'call', args: args ? namedChildren(args) : [], node: p });
    } else if (p.type === 'cascade_section') out.push({ kind: 'cascade', node: p });
    else {
      const id = namedChildren(p).find((c) => c.type === 'identifier');
      if (id) out.push({ kind: 'name', name: id.text, node: id });
    }
  }
  return out;
}

/** Giá trị của đối số (bỏ tên đối số `name: x`). */
function argValue(arg: SyntaxNode | undefined): SyntaxNode | undefined {
  if (!arg) return undefined;
  if (arg.type === 'named_argument') {
    const kids = namedChildren(arg);
    return kids[kids.length - 1];
  }
  return arg.type === 'argument' ? (namedChildren(arg)[0] ?? arg) : arg;
}

function constString(node: SyntaxNode | null | undefined): string | undefined {
  if (node?.type !== 'string_literal') return undefined;
  if (namedChildren(node).length > 0) return undefined;
  const v = literalString(node);
  return v !== undefined && !/(^|[^\\])\$/.test(v) ? v : undefined;
}

/** Chuỗi có thể có nội suy: giữ nguyên `$x` để dựng mẫu đường dẫn. */
function rawString(node: SyntaxNode | null | undefined): string | undefined {
  if (node?.type !== 'string_literal') return undefined;
  const m = /^r?('''|"""|'|")([\s\S]*)\1$/.exec(node.text);
  return m?.[2];
}

class DartWalker {
  private readonly aliases = new Set<string>();
  private fn: FnCtx | undefined;
  /** Biến router -> tiền tố khi được `mount` trong cùng hàm. */
  private routerPrefix = new Map<string, string>();

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {}

  run(): void {
    this.ctx.facts.package = '';
    this.members(this.root, this.ctx.fileNodeId, undefined);
    this.dartFrog();
  }

  private importDirective(node: SyntaxNode): void {
    const uri = node.descendantsOfType('uri')[0];
    const lit = uri ? constString(namedChildren(uri)[0]) : undefined;
    if (!lit || lit.startsWith('dart:')) return;
    const pkg = /^package:[^/]+\/(.+)$/.exec(lit);
    // package:app/models/order.dart -> lib/models/order.dart (khớp theo phần đuôi đường dẫn trong repo).
    const source = pkg ? `lib/${pkg[1]}` : lit;
    this.ctx.facts.imports.push({ local: '', source, imported: '*', line: startLineOf(node) });
    const spec = node.descendantsOfType('import_specification')[0];
    const alias = spec ? namedChildren(spec).find((c) => c.type === 'identifier') : undefined;
    if (alias) this.aliases.add(alias.text);
  }

  /** Thành phần của file hoặc thân class: chữ ký và thân hàm là hai node liền nhau. */
  private members(container: SyntaxNode, parentId: string, cls: ClassCtx | undefined): void {
    const kids = namedChildren(container);
    let annotations: SyntaxNode[] = [];
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (!c) continue;
      if (c.type === 'annotation') {
        annotations.push(c);
        continue;
      }
      const anns = annotations;
      annotations = [];
      switch (c.type) {
        case 'import_or_export':
        case 'part_directive':
        case 'part_of_directive':
          this.importDirective(c);
          break;
        case 'class_definition':
        case 'mixin_declaration':
        case 'extension_declaration':
        case 'enum_declaration':
          this.classDecl(c, parentId, anns);
          break;
        case 'function_signature':
        case 'getter_signature':
        case 'setter_signature':
        case 'method_signature':
        case 'declaration': {
          const next = kids[i + 1];
          const body = next?.type === 'function_body' ? next : undefined;
          if (body) i++;
          this.functionDecl(c, body, parentId, cls, anns);
          break;
        }
        case 'top_level_variable_declaration':
        case 'static_final_declaration_list':
          this.visit(c, parentId, new Map(), cls);
          break;
        default:
          break;
      }
    }
  }

  private classDecl(node: SyntaxNode, parentId: string, outerAnns: SyntaxNode[]): void {
    // Annotation của class cấp file nằm bên trong class_definition.
    const anns = [...outerAnns, ...namedChildren(node).filter((c) => c.type === 'annotation')];
    const nameNode = node.childForFieldName('name') ?? namedChildren(node).find((c) => c.type === 'identifier');
    if (!nameNode) return;
    const name = nameNode.text;
    const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: name, from: node, parentId, doc: docBefore(outerAnns[0] ?? node) });
    const cls: ClassCtx = { id, qn: name, fields: new Map(), members: new Set() };
    const bases: SyntaxNode[] = [];
    const sup = node.childForFieldName('superclass');
    if (sup) bases.push(...sup.descendantsOfType('type_identifier').filter((n): n is SyntaxNode => !!n));
    const ifs = node.childForFieldName('interfaces');
    if (ifs) bases.push(...ifs.descendantsOfType('type_identifier').filter((n): n is SyntaxNode => !!n));
    if (node.type === 'mixin_declaration') bases.push(...namedChildren(node).filter((c) => c.type === 'type_identifier'));
    for (const b of bases) this.ctx.addRef(id, { head: { type: 'name', name: b.text }, path: [] }, 'extends', b);

    const body = node.childForFieldName('body') ?? namedChildren(node).find((c) => c.type === 'class_body' || c.type === 'extension_body' || c.type === 'enum_body');
    // drift: class Orders extends Table -> bảng orders (hoặc `String get tableName => 'x'`).
    if (bases.some((b) => b.text === 'Table') && node.type === 'class_definition') {
      const tn = body?.text.match(/tableName\s*=>\s*['"](\w+)['"]/)?.[1];
      this.ctx.facts.tables.push({ name: tn ?? snakeCase(name), startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId: id, store: 'drift' });
    }
    // Floor: @Entity(tableName: 'orders')
    const entity = anns.find((a) => /^@Entity\b/.test(a.text));
    if (entity) {
      const tn = /tableName:\s*['"](\w+)['"]/.exec(entity.text)?.[1];
      this.ctx.facts.tables.push({ name: tn ?? name, startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId: id, store: 'floor' });
    }
    if (!body) return;
    for (const m of namedChildren(body)) {
      if (m.type === 'declaration') {
        const t = namedChildren(m).find((c) => c.type === 'type_identifier')?.text;
        for (const ii of m.descendantsOfType('initialized_identifier')) {
          const kids = ii ? namedChildren(ii) : [];
          const n = kids[0]?.text;
          const vt = kids[1]?.type === 'identifier' && /^[A-Z]/.test(kids[1].text) && kids[2] ? kids[1].text : undefined;
          if (n && (t ?? vt)) cls.fields.set(n, t ?? vt ?? '');
        }
      }
      const sig = m.type === 'method_signature' ? namedChildren(m)[0] : m.type === 'declaration' ? namedChildren(m).find((c) => c.type === 'function_signature' || c.type === 'getter_signature') : undefined;
      const n = sig?.childForFieldName('name')?.text;
      if (n) cls.members.add(n);
    }
    this.members(body, id, cls);
  }

  private functionDecl(sigNode: SyntaxNode, body: SyntaxNode | undefined, parentId: string, cls: ClassCtx | undefined, anns: SyntaxNode[]): void {
    // method_signature / declaration bọc chữ ký thật.
    let sig = sigNode;
    if (sig.type === 'method_signature' || sig.type === 'declaration') {
      const inner = namedChildren(sig).find((c) => /_signature$/.test(c.type));
      if (!inner) {
        if (sig.type === 'declaration') this.visit(sig, parentId, new Map(), cls);
        return;
      }
      sig = inner;
    }
    let name: string;
    let qnName: string;
    if (sig.type === 'constructor_signature' || sig.type === 'factory_constructor_signature' || sig.type === 'constant_constructor_signature' || sig.type === 'redirecting_factory_constructor_signature') {
      const ids = namedChildren(sig).filter((c) => c.type === 'identifier').map((c) => c.text);
      name = ids.join('.') || cls?.qn || '';
      qnName = ids.length > 1 ? (ids[ids.length - 1] ?? 'constructor') : 'constructor';
    } else {
      name = sig.childForFieldName('name')?.text ?? namedChildren(sig).find((c) => c.type === 'identifier')?.text ?? '';
      qnName = name;
    }
    if (!name) return;
    const qn = cls ? `${cls.qn}.${qnName}` : qnName;
    const id = this.ctx.addSymbol({
      kind: cls ? 'method' : 'function',
      name,
      qualifiedName: qn,
      from: sigNode,
      to: body ?? sigNode,
      parentId,
      doc: docBefore(anns[0] ?? sigNode),
    });
    const scope: Scope = new Map();
    const params: string[] = [];
    for (const p of sig.descendantsOfType('formal_parameter')) {
      if (!p) continue;
      const n = p.childForFieldName('name')?.text ?? namedChildren(p).filter((c) => c.type === 'identifier').pop()?.text;
      const t = namedChildren(p).find((c) => c.type === 'type_identifier')?.text;
      if (n) scope.set(n, t);
      if (t) params.push(t);
    }
    if (cls && !this.ctx.isTest) this.annotationRoutes(anns, id, sigNode, cls, body);
    for (const a of anns) {
      // Floor: @Query('SELECT ...'), @insert
      const q = /^@Query\(\s*(['"])([\s\S]*)\1\s*\)$/.exec(a.text);
      if (q?.[2]) this.sql(q[2], id, a);
      const w = /^@(\w+)/.exec(a.text)?.[1];
      if (w && FLOOR_WRITES.has(w) && params[0]) this.ctx.addDb(id, 'writes', { type: 'model', ref: { head: { type: 'typed', typeName: params[0] }, path: [] } }, a);
    }
    // Khởi tạo `: repo = OrderRepo(), super(x)` nằm trong chữ ký.
    const inits = namedChildren(sig).find((c) => c.type === 'initializers');
    const saved = { fn: this.fn, prefixes: this.routerPrefix };
    this.fn = { id, qn };
    this.routerPrefix = new Map();
    if (body) this.scanMounts(body);
    if (inits) this.visit(inits, id, scope, cls);
    if (body) this.visit(body, id, scope, cls);
    this.fn = saved.fn;
    this.routerPrefix = saved.prefixes;
  }

  /** shelf_router `@Route.get('/x')`, `@Route('GET', '/x')`. */
  private annotationRoutes(anns: SyntaxNode[], methodId: string, at: SyntaxNode, cls: ClassCtx, body: SyntaxNode | undefined): void {
    for (const a of anns) {
      // @Route.mount('/api') Router get _api => Api().router;
      const mount = /^@Route\.mount\(\s*['"]([^'"]*)['"]/.exec(a.text);
      if (mount) {
        const target = /([A-Z]\w*)\s*\(\s*\)\s*\.\s*(\w+)/.exec(body?.text ?? '');
        // Route @Route thuộc class; route đăng ký bằng code nằm trong getter (`Api.router`).
        if (target?.[1]) for (const fn of [target[1], `${target[1]}.${target[2] ?? ''}`]) this.ctx.facts.mounts.push({ prefix: mount[1] ?? '', samePackage: true, fn, within: cls.qn, line: startLineOf(a) });
        continue;
      }
      const m = /^@Route\.(\w+)\(\s*['"]([^'"]*)['"]/.exec(a.text) ?? /^@Route\(\s*['"](\w+)['"]\s*,\s*['"]([^'"]*)['"]/.exec(a.text);
      if (!m) continue;
      const verb = SHELF_VERBS[(m[1] ?? '').toLowerCase()] ?? (m[1] ?? 'ANY').toUpperCase();
      const qualifiedName = `${verb} ${joinRoutePath(m[2] ?? '')}`;
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: a, parentId: cls.id });
      this.ctx.addEdge(routeId, methodId, 'handles', at);
    }
  }

  /** `app.mount('/api/', api)` với `api` là router cục bộ: route của `api` mang tiền tố. */
  private scanMounts(body: SyntaxNode): void {
    for (const m of body.text.matchAll(/(\w+)\s*\.\.?\s*mount\(\s*['"]([^'"]*)['"]\s*,\s*(\w+)\s*[,)]/g)) {
      const [, outer = '', prefix = '', inner = ''] = m;
      this.routerPrefix.set(inner, joinRoutePath(this.routerPrefix.get(outer) ?? '', prefix));
    }
  }

  /** dart_frog: `routes/users/[id].dart` có `onRequest` -> route `ANY /users/:id`. */
  private dartFrog(): void {
    const m = /(?:^|\/)routes\/(.+)\.dart$/.exec(this.ctx.file);
    if (!m || this.ctx.isTest || !this.ctx.facts.imports.some((i) => i.source.includes('dart_frog'))) return;
    const handler = this.ctx.nodes.find((n) => n.qualifiedName === 'onRequest' && n.kind === 'function');
    if (!handler) return;
    const parts = (m[1] ?? '').split('/').filter((p) => p !== 'index' && !p.startsWith('_'));
    if ((m[1] ?? '').split('/').pop()?.startsWith('_')) return;
    const path = `/${parts.map((p) => p.replace(/^\[\.\.\.(.+)\]$/, '*$1').replace(/\[([^\]]+)\]/g, ':$1')).join('/')}`;
    const qualifiedName = `ANY ${path}`;
    const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: this.root, parentId: this.ctx.fileNodeId });
    this.ctx.addEdge(routeId, handler.id, 'handles', this.root);
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  private visit(node: SyntaxNode | null | undefined, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'initialized_variable_definition': {
        const kids = namedChildren(node);
        const nameNode = node.childForFieldName('name');
        const declared = kids.find((c) => c.type === 'type_identifier')?.text;
        const vi = nameNode ? kids.findIndex((k) => k.startIndex === nameNode.startIndex && k.type === nameNode.type) : -1;
        const value = kids[vi + 1];
        // Foo() / Foo.named() / new Foo(): biến có kiểu Foo.
        const after = steps(kids.slice(vi + 2, vi + 4));
        const ctorCall = after[0]?.kind === 'call' || (after[0]?.kind === 'name' && after[1]?.kind === 'call');
        const vt = value?.type === 'identifier' && /^[A-Z]/.test(value.text) && ctorCall ? value.text : value?.type === 'new_expression' ? namedChildren(value).find((c) => c.type === 'type_identifier')?.text : undefined;
        if (nameNode) scope.set(nameNode.text, declared ?? vt);
        this.children(kids.slice(vi + 1), fromId, scope, cls);
        return;
      }
      case 'function_expression': {
        const inner: Scope = new Map(scope);
        for (const p of node.descendantsOfType('formal_parameter')) {
          const n = p ? namedChildren(p).filter((c) => c.type === 'identifier').pop()?.text : undefined;
          if (n && p) inner.set(n, namedChildren(p).find((c) => c.type === 'type_identifier')?.text);
        }
        this.visit(node.childForFieldName('body') ?? namedChildren(node).pop(), fromId, inner, cls);
        return;
      }
      case 'new_expression':
      case 'const_object_expression': {
        const t = namedChildren(node).find((c) => c.type === 'type_identifier');
        const named = namedChildren(node).find((c) => c.type === 'identifier');
        if (t) this.ctx.addRef(fromId, { head: { type: 'name', name: t.text }, path: named ? [named.text] : [] }, named ? 'call' : 'new', t);
        for (const c of namedChildren(node)) if (c.type === 'arguments') this.visit(c, fromId, scope, cls);
        return;
      }
      case 'string_literal': {
        const s = constString(node);
        if (s !== undefined) this.sql(s, fromId, node);
        else this.children(namedChildren(node), fromId, scope, cls);
        return;
      }
      case 'for_statement': {
        const inner: Scope = new Map(scope);
        this.children(namedChildren(node), fromId, inner, cls);
        return;
      }
      default:
        this.children(namedChildren(node), fromId, scope, cls);
    }
  }

  /** Duyệt các node anh em: một node theo sau là selector tạo thành chuỗi gọi. */
  private children(kids: SyntaxNode[], fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (!k) continue;
      let j = i + 1;
      while (j < kids.length && CHAIN.has(kids[j]?.type ?? '')) j++;
      if (j > i + 1 && !CHAIN.has(k.type)) {
        this.chain(k, kids.slice(i + 1, j), fromId, scope, cls);
        i = j - 1;
      } else if (CHAIN.has(k.type)) {
        // Selector mồ côi (cascade trên biểu thức trước đó): chỉ duyệt đối số.
        this.visit(k, fromId, scope, cls);
      } else this.visit(k, fromId, scope, cls);
    }
  }

  private headOf(primary: SyntaxNode, scope: Scope, cls: ClassCtx | undefined, fromId: string): { head: RefHead | undefined; path: string[] } {
    switch (primary.type) {
      case 'this':
        return { head: { type: 'this' }, path: [] };
      case 'super':
        return { head: { type: 'super' }, path: [] };
      case 'identifier': {
        const n = primary.text;
        if (scope.has(n)) {
          const t = scope.get(n);
          return { head: t ? { type: 'typed', typeName: t } : { type: 'local', name: n }, path: [] };
        }
        const ft = cls?.fields.get(n);
        if (ft) return { head: { type: 'typed', typeName: ft }, path: [] };
        if (this.aliases.has(n)) return { head: undefined, path: [] };
        if (cls?.members.has(n)) return { head: { type: 'this' }, path: [n] };
        return { head: { type: 'name', name: n }, path: [] };
      }
      default:
        this.visit(primary, fromId, scope, cls);
        return { head: { type: 'unknown' }, path: [] };
    }
  }

  private chain(primary: SyntaxNode, parts: SyntaxNode[], fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    let { head, path } = this.headOf(primary, scope, cls, fromId);
    let lastNode: SyntaxNode = primary;
    // `import 'package:http/http.dart' as http`: `http.get(...)` -> hàm get của thư viện, nhưng vẫn cần tên `http` để nhận lời gọi HTTP.
    const alias = head === undefined ? primary.text : undefined;
    // Tên phía trước trong chuỗi (để biết `collection('x')` rồi `.get()`/`.add()`).
    const all = steps(parts);
    for (let s = 0; s < all.length; s++) {
      const st = all[s];
      if (!st) continue;
      if (st.kind === 'name') {
        // `svc.top()` với `import ... as svc`: tên đầu là hàm của file được import.
        if (head === undefined) head = { type: 'name', name: st.name };
        else path = [...path, st.name];
        lastNode = st.node;
        continue;
      }
      if (st.kind === 'cascade') {
        this.visit(st.node, fromId, scope, cls);
        continue;
      }
      // Lời gọi.
      const method = path.length > 0 ? (path[path.length - 1] ?? '') : head?.type === 'name' ? head.name : '';
      const ctor = path.length === 0 && head?.type === 'name' && /^[A-Z]/.test(head.name);
      const recvVar = s === 1 && primary.type === 'identifier' ? primary.text : '';
      const routed = !!head && this.route({ head, path }, recvVar, method, st.args, fromId, scope, cls, st.node);
      if (routed) {
        // router.get('/x', h): đã thành route.
      } else if (head && head.type !== 'unknown' && (path.length > 0 || head.type === 'name')) {
        const ref: Ref = { head, path };
        if (head.type !== 'local') this.ctx.addRef(fromId, ref, ctor ? 'new' : 'call', lastNode);
        this.dbCall(ref, method, st.args, all.slice(s + 1), fromId, st.node);
      } else if (head?.type === 'unknown' && path.length > 0) {
        this.ctx.addRef(fromId, { head, path }, 'call', lastNode);
      }
      if (method) this.outbound(alias && s === 1 ? { type: 'name', name: alias } : head, alias && s === 1 ? [method] : path, method, st.args, fromId, st.node);
      if (!(head && method && this.isRouteCall(head, path, method, st.args))) {
        for (const a of st.args) this.visit(a, fromId, scope, cls);
      }
      // Kết quả của lời gọi: biết kiểu khi là constructor `Foo()` / `Foo.named()`.
      const typeName = ctor && head?.type === 'name' ? head.name : undefined;
      head = typeName ? { type: 'typed', typeName } : { type: 'unknown' };
      path = [];
    }
  }

  private isRouterRecv(head: RefHead, path: string[]): boolean {
    if (path.length !== 1) return false;
    if (head.type === 'typed') return head.typeName === 'Router';
    const n = head.type === 'local' || head.type === 'name' ? head.name : '';
    return /(^|_)(router|app|api)$/i.test(n);
  }

  private isRouteCall(head: RefHead, path: string[], method: string, args: SyntaxNode[]): boolean {
    return !this.ctx.isTest && (SHELF_VERBS[method] !== undefined || method === 'mount') && this.isRouterRecv(head, path) && (constString(argValue(args[0])) ?? '').startsWith('/');
  }

  /** shelf_router: `router.get('/x', handler)`, `router.mount('/api/', Api().router)`. */
  private route(ref: Ref, recvName: string, method: string, args: SyntaxNode[], fromId: string, scope: Scope, cls: ClassCtx | undefined, at: SyntaxNode): boolean {
    if (!this.isRouteCall(ref.head, ref.path, method, args)) return false;
    const path = constString(argValue(args[0])) ?? '';
    const target = argValue(args[1]);
    if (method === 'mount') {
      if (!target) return true;
      // Api().router: route khai báo bằng @Route trong class Api.
      const cls2 = target.type === 'identifier' && /^[A-Z]/.test(target.text) ? target.text : undefined;
      const fnName = target.type === 'identifier' && !this.routerPrefix.has(target.text) && !scope.has(target.text) ? target.text : undefined;
      const names: string[] = [];
      if (cls2) {
        // Api().router: route @Route thuộc class Api; route đăng ký bằng code nằm trong getter Api.router.
        const arg = args[1];
        const member = steps(arg?.type === 'argument' ? namedChildren(arg).slice(1) : []).find((s): s is Extract<Step, { kind: 'name' }> => s.kind === 'name')?.name;
        names.push(cls2, ...(member ? [`${cls2}.${member}`] : []));
      } else if (fnName) names.push(fnName);
      const within = this.fn ? { within: this.fn.qn } : {};
      for (const fn of names) this.ctx.facts.mounts.push({ prefix: joinRoutePath(this.routerPrefix.get(recvName) ?? '', path), samePackage: true, fn, line: startLineOf(at), ...within });
      for (const a of args.slice(1)) this.visit(a, fromId, scope, cls);
      return true;
    }
    const qualifiedName = `${SHELF_VERBS[method] ?? 'ANY'} ${joinRoutePath(this.routerPrefix.get(recvName) ?? '', path)}`;
    const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: at, parentId: this.fn?.id ?? fromId });
    if (target?.type === 'identifier' && !scope.has(target.text)) {
      const h: Ref = cls?.members.has(target.text) ? { head: { type: 'this' }, path: [target.text] } : { head: { type: 'name', name: target.text }, path: [] };
      this.ctx.addRef(routeId, h, 'handler', target);
    } else if (target) this.visit(target, routeId, new Map(scope), cls);
    return true;
  }

  /** sqflite, Firestore, drift. */
  private dbCall(ref: Ref, method: string, args: SyntaxNode[], rest: Step[], fromId: string, at: SyntaxNode): void {
    const first = argValue(args[0]);
    const recv = ref.path.length >= 1 ? (ref.path.length >= 2 ? ref.path[ref.path.length - 2] : ref.head.type === 'local' || ref.head.type === 'name' ? ref.head.name : ref.head.type === 'typed' ? ref.head.typeName : '') : '';
    const name = constString(first);
    if (ref.path.length >= 1 && name && /^\w+$/.test(name) && /(db|database|txn|batch|Database|Transaction|Batch)$/.test(recv ?? '')) {
      const access = SQFLITE_READ.has(method) ? 'reads' : SQFLITE_WRITE.has(method) ? 'writes' : undefined;
      if (access) this.ctx.addDb(fromId, access, { type: 'collection', name, store: 'sqflite' }, at);
      return;
    }
    if (method === 'collection' && name) {
      const next = rest.find((s): s is Extract<Step, { kind: 'name' }> => s.kind === 'name' && (FIRESTORE_WRITE.has(s.name) || s.name === 'get' || s.name === 'snapshots'));
      this.ctx.addDb(fromId, next && FIRESTORE_WRITE.has(next.name) ? 'writes' : 'reads', { type: 'collection', name, store: 'firestore' }, at);
      return;
    }
    // drift: select(orders), into(orders).insert(...), db.update(db.orders)
    if ((DRIFT_READ.has(method) || DRIFT_WRITE.has(method)) && first && args.length === 1) {
      const last = first.type === 'identifier' ? first.text : first.descendantsOfType('identifier').pop()?.text;
      if (last && /^[a-z]\w*$/.test(last)) {
        const table = last.charAt(0).toUpperCase() + last.slice(1);
        this.ctx.addDb(fromId, DRIFT_READ.has(method) ? 'reads' : 'writes', { type: 'model', ref: { head: { type: 'name', name: table }, path: [] } }, at);
      }
    }
  }

  /** package http: `http.get(Uri.parse('...'))`; dio: `dio.get('/x')`. */
  private outbound(head: RefHead | undefined, path: string[], method: string, args: SyntaxNode[], fromId: string, at: SyntaxNode): void {
    if (!HTTP_VERBS.has(method) || path.length !== 1 || !head) return;
    const recv = head.type === 'name' || head.type === 'local' ? head.name : head.type === 'typed' ? head.typeName : '';
    const push = (fact: Omit<OutboundFact, 'from' | 'line'>) => this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(at), ...fact });
    const first = argValue(args[0]);
    let text: string | undefined;
    if (/^(dio|_dio|Dio)$|Dio$/.test(recv)) text = rawString(first);
    else if (/^(http|client|_client|httpClient|_http|Client|IOClient)$/.test(recv) && first) {
      // Uri.parse('...') / Uri.https('host', '/path'): cả chuỗi gọi nằm trong node đối số.
      const arg = args[0];
      const kids = arg?.type === 'argument' ? namedChildren(arg) : [first];
      if (first.type === 'string_literal' && kids.length === 1) text = rawString(first);
      else if (kids[0]?.text === 'Uri') {
        const st = steps(kids.slice(1));
        const fn = st.find((s): s is Extract<Step, { kind: 'name' }> => s.kind === 'name')?.name;
        const call = st.find((s): s is Extract<Step, { kind: 'call' }> => s.kind === 'call');
        if (fn === 'parse' && call) text = rawString(argValue(call.args[0]));
        else if ((fn === 'https' || fn === 'http') && call) {
          const p = rawString(argValue(call.args[1]));
          if (p !== undefined) text = p.startsWith('/') ? p : `/${p}`;
        }
      }
    }
    if (text === undefined) return;
    const url = templatePath(text, URL_INTERP);
    if (url) push({ http: { method: method.toUpperCase(), ...url } });
  }
}

export const dartAdapter: LanguageAdapter = {
  id: 'dart',
  extensions: ['.dart'],
  grammarFor: () => 'tree-sitter-dart.wasm',
  // Grammar chưa biết `library;` không tên (Dart 2.19+): đổi thành comment cùng độ dài.
  prepareSource: (source) => source.replace(/^library\s*;/gm, (m) => `//${m.slice(2)}`),
  extract(root, ctx) {
    new DartWalker(ctx, root).run();
  },
};
