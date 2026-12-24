import { namedChildren, startLineOf, endLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { docBefore, literalString, templatePath } from './common.js';
import type { Ref, RefHead } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import { pluralize, snakeCase } from './tsDb.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * PHP: class/interface/trait/enum, method, hàm, namespace + `use`.
 * Route: Laravel (`Route::get`, `[C::class, 'm']`, `'C@m'`, `Route::resource`, nhóm `prefix`/`group`, `routes/api.php` có
 * tiền tố `/api`), Symfony (`#[Route]` và `@Route` trong docblock), Slim (`$app->get`).
 * DB: Eloquent (model, `$table`, `Order::where(...)->get()`, `$order->save()`), `DB::table('x')`, Doctrine (`#[ORM\Entity]`,
 * `#[ORM\Table]`, repository), SQL trong chuỗi (PDO).
 * Ra ngoài: Guzzle, Laravel `Http::get`. Job Laravel: `X::dispatch()` gọi tới `X::handle`.
 */

const TYPE_DECLS = new Set(['class_declaration', 'interface_declaration', 'trait_declaration', 'enum_declaration']);
const ROUTE_VERBS: Record<string, string> = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE', options: 'OPTIONS', any: 'ANY', match: 'ANY' };
const ELOQUENT_READS = new Set([
  'all', 'find', 'findOrFail', 'findMany', 'first', 'firstOrFail', 'firstWhere', 'get', 'where', 'whereIn', 'whereHas', 'paginate',
  'simplePaginate', 'count', 'pluck', 'query', 'with', 'latest', 'oldest', 'exists', 'sum', 'max', 'min', 'avg', 'select', 'orderBy',
  'cursor', 'chunk', 'value', 'sole', 'findBy', 'findOneBy', 'findAll',
]);
const ELOQUENT_WRITES = new Set([
  'create', 'insert', 'update', 'delete', 'destroy', 'updateOrCreate', 'firstOrCreate', 'upsert', 'truncate', 'forceCreate', 'save',
  'forceDelete', 'increment', 'decrement', 'insertGetId', 'updateOrInsert', 'restore', 'persist', 'remove',
]);
/** Facade Laravel / class tiện ích: không phải model. */
const NOT_MODELS = new Set(['Route', 'DB', 'Cache', 'Log', 'Auth', 'Http', 'Storage', 'Config', 'Session', 'Event', 'Queue', 'Mail', 'Validator', 'Str', 'Arr', 'Carbon', 'Hash', 'Gate', 'Schema', 'Artisan', 'App', 'Request', 'Response', 'Redirect', 'View', 'URL', 'Lang', 'Notification', 'Bus', 'Crypt', 'Cookie', 'File', 'self', 'static', 'parent']);
const MODEL_BASES = /^(Model|Authenticatable|Pivot|MorphPivot|User)$/;
const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

interface ClassCtx {
  id: string;
  qn: string;
  name: string;
  fields: Map<string, string>;
}

type Scope = Map<string, string | undefined>;

function nameText(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'name') return node.text;
  if (node.type === 'qualified_name' || node.type === 'namespace_name') return node.text.replace(/^\\/, '').replace(/\\/g, '.');
  if (node.type === 'named_type' || node.type === 'optional_type') return nameText(node.namedChildren[0]);
  return undefined;
}

function varName(node: SyntaxNode | null | undefined): string | undefined {
  return node?.type === 'variable_name' ? node.namedChildren[0]?.text : undefined;
}

function args(call: SyntaxNode): SyntaxNode[] {
  // Attribute PHP 8 để tham số ở trường `parameters`.
  const list = call.childForFieldName('arguments') ?? call.childForFieldName('parameters');
  return (list ? namedChildren(list) : []).map((a) => (a.type === 'argument' ? (a.namedChildren[a.namedChildren.length - 1] ?? a) : a));
}

/** Tham số có tên `name: value` (PHP 8) của một danh sách arguments. */
function namedArg(owner: SyntaxNode, key: string): SyntaxNode | undefined {
  const list = owner.childForFieldName('arguments') ?? owner.childForFieldName('parameters');
  for (const a of list ? namedChildren(list) : []) {
    if (a.type === 'argument' && a.childForFieldName('name')?.text === key) return a.namedChildren[a.namedChildren.length - 1] ?? undefined;
  }
  return undefined;
}

function arrayStrings(node: SyntaxNode | undefined): string[] {
  if (!node) return [];
  if (node.type !== 'array_creation_expression') {
    const s = literalString(node);
    return s === undefined ? [] : [s];
  }
  return namedChildren(node).flatMap((e) => {
    const s = literalString(e.namedChildren[e.namedChildren.length - 1]);
    return s === undefined ? [] : [s];
  });
}

/** `['prefix' => 'admin']` -> 'admin'. */
function arrayKey(node: SyntaxNode | undefined, key: string): string | undefined {
  if (node?.type !== 'array_creation_expression') return undefined;
  for (const e of namedChildren(node)) {
    const kids = namedChildren(e);
    if (kids.length === 2 && literalString(kids[0]) === key) return literalString(kids[1]);
  }
  return undefined;
}

function urlOf(node: SyntaxNode | undefined): { path: string; prefixUnknown: boolean } | undefined {
  if (!node) return undefined;
  const lit = literalString(node);
  if (lit !== undefined) return templatePath(lit, /\{[^}]*\}/);
  if (node.type === 'encapsed_string') {
    const text = node.text.slice(1, -1).replace(/\{?\$[\w>-]+\}?/g, '{v}');
    return templatePath(text, /\{v\}/);
  }
  if (node.type === 'binary_expression' && node.childForFieldName('operator')?.text === '.') {
    const right = literalString(node.childForFieldName('right'));
    if (right?.startsWith('/')) return { path: right, prefixUnknown: true };
  }
  return undefined;
}

class PhpWalker {
  private readonly uses = new Map<string, string>();
  private prefixStack: string[] = [];
  /** Namespace controller của nhóm route Laravel cũ (`'namespace' => 'Api'`). */
  private namespaceStack: string[] = [];
  private readonly isApiRoutes: boolean;

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {
    this.isApiRoutes = /(^|\/)routes\/api\.php$/.test(ctx.file);
  }

  run(): void {
    let ns = '';
    for (const c of namedChildren(this.root)) {
      if (c.type === 'namespace_definition') ns = nameText(c.childForFieldName('name')) ?? '';
      else if (c.type === 'namespace_use_declaration') this.useDecl(c);
    }
    this.ctx.facts.package = ns;
    if (this.isApiRoutes) this.prefixStack = ['/api'];
    this.statements(this.root);
  }

  private statements(container: SyntaxNode): void {
    for (const c of namedChildren(container)) {
      if (TYPE_DECLS.has(c.type)) this.typeDecl(c);
      else if (c.type === 'function_definition') this.func(c);
      else if (c.type === 'namespace_definition') {
        const body = c.childForFieldName('body');
        if (body) this.statements(body);
      } else if (c.type !== 'namespace_use_declaration' && c.type !== 'php_tag' && c.type !== 'comment') {
        this.visit(c, this.ctx.fileNodeId, new Map(), undefined);
      }
    }
  }

  private useDecl(node: SyntaxNode): void {
    const line = startLineOf(node);
    const group = namedChildren(node).find((c) => c.type === 'namespace_use_group');
    const groupPrefix = group ? nameText(namedChildren(node).find((c) => c.type === 'namespace_name')) : undefined;
    const clauses = group ? namedChildren(group) : namedChildren(node);
    for (const clause of clauses) {
      if (clause.type !== 'namespace_use_clause' && clause.type !== 'namespace_use_group_clause') continue;
      const target = namedChildren(clause).find((c) => c.type === 'qualified_name' || c.type === 'name' || c.type === 'namespace_name');
      const full = [groupPrefix, nameText(target)].filter(Boolean).join('.');
      if (!full) continue;
      const parts = full.split('.');
      const last = parts[parts.length - 1] ?? full;
      const alias = clause.childForFieldName('alias')?.text ?? last;
      this.uses.set(alias, full);
      this.ctx.facts.imports.push({ local: alias, source: parts.slice(0, -1).join('.'), imported: last, line });
    }
  }

  private typeRef(name: string): Ref | undefined {
    const parts = name.split('.');
    if (parts.length > 1) {
      // Tên đầy đủ \App\Models\Order: thêm import ẩn để tra theo namespace.
      const last = parts[parts.length - 1] ?? name;
      if (!this.uses.has(last)) {
        this.uses.set(last, name);
        this.ctx.facts.imports.push({ local: last, source: parts.slice(0, -1).join('.'), imported: last, line: 1 });
      }
      return { head: { type: 'name', name: last }, path: [] };
    }
    if (NOT_MODELS.has(name) && (name === 'self' || name === 'static')) return { head: { type: 'this' }, path: [] };
    if (name === 'parent') return { head: { type: 'super' }, path: [] };
    return { head: { type: 'name', name }, path: [] };
  }

  private typeDecl(node: SyntaxNode): void {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: name, from: node, parentId: this.ctx.fileNodeId, doc: docBefore(node) });
    const cls: ClassCtx = { id, qn: name, name, fields: new Map() };
    let isModel = false;
    for (const c of namedChildren(node)) {
      if (c.type !== 'base_clause' && c.type !== 'class_interface_clause') continue;
      for (const b of namedChildren(c)) {
        const t = nameText(b);
        if (!t) continue;
        if (c.type === 'base_clause' && MODEL_BASES.test(t.split('.').pop() ?? t)) isModel = true;
        const r = this.typeRef(t);
        if (r) this.ctx.addRef(id, r, 'extends', b);
      }
    }
    const body = node.childForFieldName('body');
    const members = body ? namedChildren(body) : [];
    let tableName: string | undefined;
    for (const m of members) {
      if (m.type === 'property_declaration') {
        const t = nameText(m.childForFieldName('type'));
        for (const el of namedChildren(m)) {
          if (el.type !== 'property_element') continue;
          const n = varName(el.childForFieldName('name'));
          if (n && t) cls.fields.set(n, t);
          if (n === 'table') tableName = literalString(el.childForFieldName('default_value'));
        }
      } else if (m.type === 'use_declaration') {
        // trait: method của trait coi như kế thừa
        for (const t of namedChildren(m)) {
          const tn = nameText(t);
          const r = tn ? this.typeRef(tn) : undefined;
          if (r) this.ctx.addRef(id, r, 'extends', t);
        }
      }
    }
    // Model Eloquent hoặc entity Doctrine.
    const attrs = this.attributes(node);
    const doc = docBefore(node) ?? '';
    const doctrine = attrs.some((a) => /(^|\\)(ORM\\)?Entity$/.test(a.name)) || /@ORM\\Entity\b/.test(this.rawDocBefore(node));
    if (doctrine) {
      const t = attrs.find((a) => /(^|\\)(ORM\\)?Table$/.test(a.name));
      const fromAttr = t ? literalString(namedArg(t.node, 'name')) : undefined;
      const fromDoc = /@ORM\\Table\(\s*name\s*=\s*"([^"]+)"/.exec(this.rawDocBefore(node))?.[1];
      this.ctx.facts.tables.push({ name: fromAttr ?? fromDoc ?? snakeCase(name), startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId: id, store: 'doctrine' });
    } else if (isModel) {
      this.ctx.facts.tables.push({ name: tableName ?? pluralize(snakeCase(name)), startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId: id, store: 'eloquent' });
    }
    void doc;

    // Symfony: #[Route('/api/orders')] trên class là tiền tố.
    const classRoute = attrs.find((a) => a.name.endsWith('Route'));
    const classPrefix = classRoute ? (literalString(args(classRoute.node)[0]) ?? '') : (/@Route\(\s*"([^"]*)"/.exec(this.rawDocBefore(node))?.[1] ?? undefined);

    for (const m of members) {
      if (m.type === 'method_declaration') this.method(m, cls, classPrefix);
      else if (m.type === 'property_declaration' || m.type === 'const_declaration') this.visit(m, id, new Map(), cls);
    }
  }

  private rawDocBefore(node: SyntaxNode): string {
    const prev = node.previousNamedSibling;
    return prev?.type === 'comment' && prev.text.startsWith('/**') ? prev.text : '';
  }

  private attributes(node: SyntaxNode): { name: string; node: SyntaxNode }[] {
    const list = node.childForFieldName('attributes');
    return (list?.descendantsOfType('attribute') ?? []).flatMap((a) => (a ? [{ name: a.namedChildren[0]?.text ?? '', node: a }] : []));
  }

  private func(node: SyntaxNode): void {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    const id = this.ctx.addSymbol({ kind: 'function', name, qualifiedName: name, from: node, parentId: this.ctx.fileNodeId, doc: docBefore(node) });
    this.visit(node.childForFieldName('body'), id, this.params(node, undefined), undefined);
  }

  private params(node: SyntaxNode, cls: ClassCtx | undefined): Scope {
    const scope: Scope = new Map();
    const list = node.childForFieldName('parameters');
    for (const p of list ? namedChildren(list) : []) {
      const n = varName(p.childForFieldName('name'));
      const t = nameText(p.childForFieldName('type'));
      if (n) scope.set(n, t);
      if (p.type === 'property_promotion_parameter' && n && t && cls) cls.fields.set(n, t);
    }
    return scope;
  }

  private method(m: SyntaxNode, cls: ClassCtx, classPrefix: string | undefined): void {
    const raw = m.childForFieldName('name')?.text;
    if (!raw) return;
    const name = raw === '__construct' ? 'constructor' : raw;
    const id = this.ctx.addSymbol({ kind: 'method', name: raw === '__construct' ? cls.name : raw, qualifiedName: `${cls.qn}.${name}`, from: m, parentId: cls.id, doc: docBefore(m) });
    const scope = this.params(m, cls);
    // $this->x = $x với $x có kiểu: field có kiểu.
    for (const asg of m.descendantsOfType('assignment_expression')) {
      const left = asg?.childForFieldName('left');
      const right = asg?.childForFieldName('right');
      if (left?.type === 'member_access_expression' && varName(left.childForFieldName('object')) === 'this') {
        const field = left.childForFieldName('name')?.text;
        const t = right?.type === 'variable_name' ? scope.get(varName(right) ?? '') : right?.type === 'object_creation_expression' ? nameText(right.namedChildren[0]) : undefined;
        if (field && t && !cls.fields.has(field)) cls.fields.set(field, t);
      }
    }
    if (!this.ctx.isTest) this.symfonyRoutes(m, id, cls, classPrefix);
    // Doctrine: parent::__construct($registry, Order::class) trong repository.
    if (raw === '__construct') {
      for (const c of m.descendantsOfType('scoped_call_expression')) {
        if (c?.childForFieldName('scope')?.text !== 'parent' || c.childForFieldName('name')?.text !== '__construct') continue;
        const entity = args(c).find((a) => a.type === 'class_constant_access_expression');
        const en = entity ? nameText(entity.namedChildren[0]) : undefined;
        const er = en ? this.typeRef(en) : undefined;
        if (er) (this.ctx.facts.modelAliases ??= []).push({ owner: cls.id, entity: er });
      }
    }
    this.visit(m.childForFieldName('body'), id, scope, cls);
  }

  private symfonyRoutes(m: SyntaxNode, methodId: string, cls: ClassCtx, classPrefix: string | undefined): void {
    const add = (path: string, verbs: string[], at: SyntaxNode) => {
      for (const v of verbs.length > 0 ? verbs : ['ANY']) {
        const qualifiedName = `${v.toUpperCase()} ${joinRoutePath(classPrefix ?? '', path)}`;
        const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: at, parentId: cls.id });
        this.ctx.addEdge(routeId, methodId, 'handles', at);
      }
    };
    for (const a of this.attributes(m)) {
      if (!a.name.endsWith('Route') && !/^(Get|Post|Put|Patch|Delete)$/.test(a.name)) continue;
      const path = literalString(args(a.node)[0]) ?? literalString(namedArg(a.node, 'path')) ?? '';
      const verbs = a.name.endsWith('Route') ? arrayStrings(namedArg(a.node, 'methods')) : [a.name];
      add(path, verbs, a.node);
    }
    const doc = this.rawDocBefore(m);
    for (const match of doc.matchAll(/@Route\(\s*"([^"]*)"([^)]*)\)/g)) {
      const verbs = /methods\s*=\s*\{([^}]*)\}/.exec(match[2] ?? '')?.[1]?.match(/"(\w+)"/g)?.map((s) => s.slice(1, -1)) ?? [];
      add(match[1] ?? '', verbs, m);
    }
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  /** Gốc của biểu thức nhận lời gọi: `$this->repo`, `$order`, `Order::query()`. */
  private receiver(obj: SyntaxNode | null, scope: Scope, cls: ClassCtx | undefined): { head: RefHead; path: string[] } | undefined {
    if (!obj) return undefined;
    if (obj.type === 'variable_name') {
      const n = varName(obj) ?? '';
      if (n === 'this') return { head: { type: 'this' }, path: [] };
      const t = scope.get(n);
      return t ? { head: { type: 'typed', typeName: t }, path: [] } : { head: { type: 'local', name: n }, path: [] };
    }
    if (obj.type === 'member_access_expression' || obj.type === 'nullsafe_member_access_expression') {
      const inner = obj.childForFieldName('object');
      const field = obj.childForFieldName('name')?.text ?? '';
      if (varName(inner) === 'this') {
        const t = cls?.fields.get(field);
        return t ? { head: { type: 'typed', typeName: t }, path: [] } : { head: { type: 'this' }, path: [field] };
      }
      const base = this.receiver(inner, scope, cls);
      return base ? { head: base.head, path: [...base.path, field] } : undefined;
    }
    if (obj.type === 'name' || obj.type === 'qualified_name') {
      const t = nameText(obj);
      return t ? this.typeRef(t) : undefined;
    }
    return { head: { type: 'unknown' }, path: [] };
  }

  private visit(node: SyntaxNode | null, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'member_call_expression':
      case 'nullsafe_member_call_expression':
        this.memberCall(node, fromId, scope, cls);
        return;
      case 'scoped_call_expression':
        this.staticCall(node, fromId, scope, cls);
        return;
      case 'function_call_expression': {
        const fn = node.childForFieldName('function');
        const n = nameText(fn);
        if (n && fn) {
          const r = this.typeRef(n);
          if (r) this.ctx.addRef(fromId, r, 'call', fn);
        } else this.visit(fn, fromId, scope, cls);
        for (const a of args(node)) this.visit(a, fromId, scope, cls);
        return;
      }
      case 'object_creation_expression': {
        const t = nameText(node.namedChildren[0]);
        const r = t ? this.typeRef(t) : undefined;
        if (r) this.ctx.addRef(fromId, r, 'new', node);
        for (const c of namedChildren(node).slice(1)) this.visit(c, fromId, scope, cls);
        return;
      }
      case 'assignment_expression': {
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        const n = varName(left);
        if (n && right?.type === 'object_creation_expression') scope.set(n, nameText(right.namedChildren[0]));
        else if (n && !scope.has(n)) scope.set(n, undefined);
        this.visit(right, fromId, scope, cls);
        return;
      }
      case 'anonymous_function':
      case 'arrow_function': {
        const inner: Scope = new Map(scope);
        for (const [k, v] of this.params(node, undefined)) inner.set(k, v);
        this.visit(node.childForFieldName('body'), fromId, inner, cls);
        return;
      }
      case 'string':
      case 'encapsed_string':
      case 'heredoc':
      case 'nowdoc':
        this.sql(literalString(node) ?? node.text, fromId, node);
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, cls);
    }
  }

  private memberCall(call: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const obj = call.childForFieldName('object');
    const nameNode = call.childForFieldName('name');
    const name = nameNode?.text ?? '';
    const list = args(call);
    // Laravel: Route::prefix('admin')->group(function () { ... })
    if (name === 'group' && this.routeChain(obj)) {
      const prefix = this.chainPrefix(obj, 'prefix');
      const ns = this.chainPrefix(obj, 'namespace');
      const fn = list.find((a) => a.type === 'anonymous_function' || a.type === 'arrow_function');
      if (fn) {
        this.prefixStack.push(prefix);
        this.namespaceStack.push(ns);
        this.visit(fn, fromId, scope, cls);
        this.prefixStack.pop();
        this.namespaceStack.pop();
        return;
      }
    }
    // Slim/Lumen: $app->get('/x', handler)
    if (!this.ctx.isTest && ROUTE_VERBS[name] && /^\$(app|router|group|r|route)$/.test(obj?.text ?? '') && literalString(list[0])?.startsWith('/')) {
      this.addRoute(call, ROUTE_VERBS[name] ?? 'ANY', literalString(list[0]) ?? '', list.slice(1), fromId, scope, cls);
      return;
    }
    const base = this.receiver(obj, scope, cls);
    if (base && nameNode) {
      this.ctx.addRef(fromId, { head: base.head, path: [...base.path, name] }, 'call', nameNode);
      if (base.head.type === 'typed' && base.path.length === 0) this.modelAccess(base.head, name, fromId, call);
    }
    // Chuỗi Eloquent: Order::where(...)->update(...) -> ghi.
    const root = this.chainRoot(obj);
    if (root && (ELOQUENT_READS.has(name) || ELOQUENT_WRITES.has(name))) {
      const model = nameText(root.childForFieldName('scope'));
      if (model && !NOT_MODELS.has(model)) {
        const r = this.typeRef(model);
        if (r) this.ctx.addDb(fromId, ELOQUENT_WRITES.has(name) ? 'writes' : 'reads', { type: 'model', ref: r }, call);
      } else if (model === 'DB' && root.childForFieldName('name')?.text === 'table') {
        const t = literalString(args(root)[0]);
        if (t) this.ctx.addDb(fromId, ELOQUENT_WRITES.has(name) ? 'writes' : 'reads', { type: 'collection', name: t, store: 'laravel' }, call);
      }
    }
    this.guzzle(call, obj, name, list, fromId);
    if (obj && obj.type !== 'variable_name' && obj.type !== 'member_access_expression') this.visit(obj, fromId, scope, cls);
    for (const a of list) this.visit(a, fromId, scope, cls);
  }

  /** Lời gọi tĩnh gốc của một chuỗi `X::a()->b()->c()`. */
  private chainRoot(obj: SyntaxNode | null): SyntaxNode | undefined {
    let cur = obj;
    while (cur?.type === 'member_call_expression') cur = cur.childForFieldName('object');
    return cur?.type === 'scoped_call_expression' ? cur : undefined;
  }

  private routeChain(obj: SyntaxNode | null): boolean {
    const root = this.chainRoot(obj) ?? (obj?.type === 'scoped_call_expression' ? obj : undefined);
    return nameText(root?.childForFieldName('scope')) === 'Route';
  }

  /** `Route::middleware('x')->prefix('admin')` -> 'admin' (hoặc giá trị của `namespace(...)`). */
  private chainPrefix(obj: SyntaxNode | null, method: 'prefix' | 'namespace'): string {
    let cur = obj;
    while (cur) {
      const n = cur.childForFieldName('name')?.text;
      if (n === method) return literalString(args(cur)[0]) ?? '';
      if (cur.type === 'scoped_call_expression') break;
      cur = cur.childForFieldName('object');
    }
    return '';
  }

  private staticCall(call: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const scopeNode = call.childForFieldName('scope');
    const cname = nameText(scopeNode) ?? scopeNode?.text ?? '';
    const nameNode = call.childForFieldName('name');
    const name = nameNode?.text ?? '';
    const list = args(call);
    if (cname === 'Route' && !this.ctx.isTest) {
      if (name === 'group') {
        const fn = list.find((a) => a.type === 'anonymous_function' || a.type === 'arrow_function');
        this.prefixStack.push(arrayKey(list[0], 'prefix') ?? '');
        this.namespaceStack.push(arrayKey(list[0], 'namespace') ?? '');
        if (fn) this.visit(fn, fromId, scope, cls);
        this.prefixStack.pop();
        this.namespaceStack.pop();
        return;
      }
      if (name === 'resource' || name === 'apiResource') return this.resource(call, name === 'apiResource', list, fromId, scope, cls);
      const verb = ROUTE_VERBS[name];
      const path = literalString(name === 'match' ? list[1] : list[0]);
      if (verb && path !== undefined) {
        const verbs = name === 'match' ? arrayStrings(list[0]) : [verb];
        for (const v of verbs.length === 1 ? verbs : ['ANY']) this.addRoute(call, v.toUpperCase(), path, list.slice(name === 'match' ? 2 : 1), fromId, scope, cls);
        return;
      }
    }
    if (cname === 'Http' && HTTP_VERBS.has(name)) {
      const url = urlOf(list[0]);
      if (url) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: { method: name.toUpperCase(), ...url } });
    }
    const r = this.typeRef(cname);
    if (r && nameNode) {
      this.ctx.addRef(fromId, { head: r.head, path: [...r.path, name] }, 'call', nameNode);
      // Job Laravel: ProcessOrder::dispatch() chạy ProcessOrder::handle()
      if (/^dispatch(Sync|Now|If|Unless|AfterResponse)?$/.test(name)) this.ctx.addRef(fromId, { head: r.head, path: [...r.path, 'handle'] }, 'call', nameNode);
      if (!NOT_MODELS.has(cname) && (ELOQUENT_READS.has(name) || ELOQUENT_WRITES.has(name)) && call.parent?.type !== 'member_call_expression') {
        this.ctx.addDb(fromId, ELOQUENT_WRITES.has(name) ? 'writes' : 'reads', { type: 'model', ref: r }, call);
      }
    }
    for (const a of list) this.visit(a, fromId, scope, cls);
  }

  /** `$order->save()`, `$repo->findAll()` với biến có kiểu model/repository. */
  private modelAccess(head: RefHead, method: string, fromId: string, at: SyntaxNode): void {
    if (head.type !== 'typed') return;
    const access = ELOQUENT_WRITES.has(method) ? 'writes' : ELOQUENT_READS.has(method) ? 'reads' : undefined;
    if (access && !NOT_MODELS.has(head.typeName)) this.ctx.addDb(fromId, access, { type: 'model', ref: { head, path: [] } }, at);
  }

  private addRoute(call: SyntaxNode, verb: string, path: string, handlers: SyntaxNode[], fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const qualifiedName = `${verb} ${joinRoutePath(...this.prefixStack, path)}`;
    const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: call, parentId: fromId });
    const h = handlers[handlers.length - 1];
    if (!h) return;
    const ref = this.handlerRef(h);
    if (ref) this.ctx.addRef(routeId, ref, 'handler', h);
    else this.visit(h, routeId, scope, cls);
  }

  /** `[OrderController::class, 'show']`, `'OrderController@show'`, `OrderController::class` (invokable). */
  private handlerRef(h: SyntaxNode): Ref | undefined {
    if (h.type === 'array_creation_expression') {
      const [c, m] = namedChildren(h).map((e) => e.namedChildren[e.namedChildren.length - 1]);
      const cn = c?.type === 'class_constant_access_expression' ? nameText(c.namedChildren[0]) : undefined;
      const mn = literalString(m);
      const r = cn ? this.typeRef(cn) : undefined;
      return r && mn ? { head: r.head, path: [...r.path, mn] } : undefined;
    }
    if (h.type === 'class_constant_access_expression') {
      const cn = nameText(h.namedChildren[0]);
      const r = cn ? this.typeRef(cn) : undefined;
      return r ? { head: r.head, path: [...r.path, '__invoke'] } : undefined;
    }
    const s = literalString(h);
    const m = s ? /^([\w\\]+)@(\w+)$/.exec(s) : null;
    if (m?.[1] && m[2]) {
      // Laravel cũ: controller tra trong App\Http\Controllers.
      const cn = m[1].replace(/\\/g, '.');
      const full = cn.includes('.') ? cn : this.controllerNamespace(cn);
      const r = this.typeRef(full);
      return r ? { head: r.head, path: [...r.path, m[2]] } : undefined;
    }
    return undefined;
  }

  /** Laravel cũ: controller viết bằng chuỗi nằm trong App\Http\Controllers (+ namespace của nhóm). */
  private controllerNamespace(cn: string): string {
    return ['App.Http.Controllers', ...this.namespaceStack.filter(Boolean).map((n) => n.replace(/\\/g, '.')), cn].join('.');
  }

  /** `Route::resource('photos', PhotoController::class)` -> 7 route REST (apiResource: 5). */
  private resource(call: SyntaxNode, api: boolean, list: SyntaxNode[], fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const name = literalString(list[0]);
    const ctrlString = literalString(list[1]);
    const ctrl =
      list[1]?.type === 'class_constant_access_expression'
        ? nameText(list[1].namedChildren[0])
        : ctrlString
          ? ctrlString.includes('\\')
            ? ctrlString.replace(/\\/g, '.')
            : this.controllerNamespace(ctrlString)
          : undefined;
    if (!name || !ctrl) return;
    // ['only' => [...]] / ['except' => [...]] hoặc ->only([...]) / ->except([...]) phía sau.
    const options = list[2];
    let only: string[] | undefined;
    let except: string[] = [];
    for (const e of options?.type === 'array_creation_expression' ? namedChildren(options) : []) {
      const kids = namedChildren(e);
      const key = literalString(kids[0]);
      if (key === 'only') only = arrayStrings(kids[1]);
      if (key === 'except') except = arrayStrings(kids[1]);
    }
    const chained = call.parent?.type === 'member_call_expression' ? call.parent : undefined;
    const chainName = chained?.childForFieldName('name')?.text;
    if (chained && chainName === 'only') only = arrayStrings(args(chained)[0]);
    if (chained && chainName === 'except') except = arrayStrings(args(chained)[0]);
    const base = `/${name.replace(/\./g, '/')}`;
    const actions: [string, string, string][] = [
      ['GET', base, 'index'],
      ['GET', `${base}/create`, 'create'],
      ['POST', base, 'store'],
      ['GET', `${base}/{id}`, 'show'],
      ['GET', `${base}/{id}/edit`, 'edit'],
      ['PUT', `${base}/{id}`, 'update'],
      ['DELETE', `${base}/{id}`, 'destroy'],
    ];
    const r = this.typeRef(ctrl);
    for (const [verb, path, action] of actions) {
      if (api && (action === 'create' || action === 'edit')) continue;
      if ((only && !only.includes(action)) || except.includes(action)) continue;
      const qualifiedName = `${verb} ${joinRoutePath(...this.prefixStack, path)}`;
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: call, parentId: fromId });
      if (r) this.ctx.addRef(routeId, { head: r.head, path: [...r.path, action] }, 'handler', call);
    }
    void scope;
    void cls;
  }

  /** Guzzle: `$client->get('/api/x')`, `$client->request('POST', '/x')`. */
  private guzzle(call: SyntaxNode, obj: SyntaxNode | null, name: string, list: SyntaxNode[], fromId: string): void {
    const recv = obj?.text ?? '';
    let method: string | undefined;
    let url: ReturnType<typeof urlOf>;
    // Test Laravel: $this->getJson('/api/orders'), $this->post('/login')
    const testCall = /^(get|post|put|patch|delete|options)(Json)?$/.exec(name);
    if (this.ctx.isTest && recv === '$this' && testCall?.[1]) {
      url = urlOf(list[0]);
      if (url) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: { method: testCall[1].toUpperCase(), ...url } });
      return;
    }
    if (!/(client|http|guzzle)$/i.test(recv)) return;
    if (HTTP_VERBS.has(name) || /^(get|post|put|patch|delete)Async$/.test(name)) {
      method = name.replace(/Async$/, '').toUpperCase();
      url = urlOf(list[0]);
    } else if (name === 'request' || name === 'requestAsync') {
      method = literalString(list[0])?.toUpperCase();
      url = urlOf(list[1]);
    }
    if (method && url) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: { method, ...url } });
  }
}

export const phpAdapter: LanguageAdapter = {
  id: 'php',
  extensions: ['.php'],
  grammarFor: () => 'tree-sitter-php.wasm',
  extract(root, ctx) {
    new PhpWalker(ctx, root).run();
  },
};
