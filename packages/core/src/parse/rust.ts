import { namedChildren, startLineOf, endLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { docBefore, literalString, templatePath } from './common.js';
import type { RefHead } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Rust: hàm, struct/enum/trait/union, method trong `impl` (kể cả impl ở file khác), module theo đường dẫn file
 * (`src/orders/service.rs` -> `crate.orders.service`), `use crate::/super::/self::`, `mod x { }` lồng.
 * Route: Actix/Rocket (`#[get("/x")]`, `web::scope("/api").service(f)`, `.route("/x", web::get().to(h))`,
 * `mount("/api", routes![a, b])`), Axum (`Router::new().route("/x", get(a).post(b))`, `.nest("/api", ...)`).
 * DB: SQLx (`query!`, `query_as!`, `query(...)`), Diesel (`table!`, `#[diesel(table_name)]`, `orders::table`), SeaORM.
 * Ra ngoài: reqwest.
 */

const ROUTE_ATTRS: Record<string, string> = { get: 'GET', post: 'POST', put: 'PUT', delete: 'DELETE', patch: 'PATCH', head: 'HEAD', options: 'OPTIONS' };
const AXUM_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'any']);
const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head']);

interface ImplCtx {
  type: string;
  parentId: string;
  fields: Map<string, string>;
}

type Scope = Map<string, string | undefined>;

function typeName(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'type_identifier':
    case 'primitive_type':
      return node.text;
    case 'scoped_type_identifier':
      return node.text.replace(/::/g, '.');
    case 'generic_type': {
      const base = typeName(node.childForFieldName('type'));
      // Arc<Repo>, Box<Repo>, Option<Repo>: kiểu bên trong mới là thứ được gọi method.
      if (base && /^(Arc|Rc|Box|Option|RefCell|Mutex|RwLock|Cell|web\.Data|Data|State|Extension)$/.test(base)) {
        const args = node.childForFieldName('type_arguments');
        return typeName(args ? namedChildren(args)[0] : undefined) ?? base;
      }
      return base;
    }
    case 'reference_type':
    case 'pointer_type':
      return typeName(node.childForFieldName('type'));
    default:
      return undefined;
  }
}

/** Chuỗi trong `format!("{}/orders/{}", base, id)`, literal, hoặc `&format!(...)`. */
function urlOf(node: SyntaxNode | undefined): { path: string; prefixUnknown: boolean } | undefined {
  if (!node) return undefined;
  if (node.type === 'reference_expression') return urlOf(node.childForFieldName('value') ?? undefined);
  const lit = literalString(node);
  if (lit !== undefined) return templatePath(lit, /\{[^}]*\}/);
  if (node.type === 'macro_invocation' && /^(format|std::format)$/.test(node.childForFieldName('macro')?.text ?? '')) {
    const s = node.descendantsOfType('string_literal')[0];
    const text = s ? literalString(s) : undefined;
    if (text !== undefined) return templatePath(text, /\{[^}]*\}/);
  }
  return undefined;
}

function args(call: SyntaxNode): SyntaxNode[] {
  const a = call.childForFieldName('arguments');
  return a ? namedChildren(a).filter((c) => c.type !== 'line_comment' && c.type !== 'block_comment') : [];
}

class RustWalker {
  /** Gốc crate (thư mục chứa src/) và đường dẫn module của file. */
  private readonly crateRoot: string;
  private readonly modPath: string[];
  private readonly isCrateRoot: boolean;
  private readonly structFields = new Map<string, Map<string, string>>();
  private readonly classIds = new Map<string, string>();
  /** Tiền tố router Axum/Actix đang duyệt (`nest`, `scope`). */
  private prefixStack: string[] = [];

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {
    const path = ctx.file;
    const at = path.lastIndexOf('src/');
    if (at >= 0 && (at === 0 || path[at - 1] === '/')) {
      this.crateRoot = path.slice(0, at);
      const rel = path.slice(at + 4).replace(/\.rs$/, '');
      const parts = rel.split('/');
      if (parts[0] === 'bin' || rel === 'main' || rel === 'lib') this.modPath = [];
      else this.modPath = parts[parts.length - 1] === 'mod' ? parts.slice(0, -1) : parts;
      this.isCrateRoot = rel === 'main' || rel === 'lib' || parts[0] === 'bin';
    } else {
      // tests/, examples/, build.rs: crate riêng.
      this.crateRoot = `${path}#`;
      this.modPath = [];
      this.isCrateRoot = true;
    }
  }

  private pkg(mods: string[]): string {
    return `${this.crateRoot}crate${mods.map((m) => `.${m}`).join('')}`;
  }

  run(): void {
    this.ctx.facts.package = this.pkg(this.modPath);
    // crate::, super::, self:: dùng như tên import.
    const line = 1;
    this.ctx.facts.imports.push({ local: 'crate', source: this.pkg([]), imported: '*', line });
    if (this.modPath.length > 0) this.ctx.facts.imports.push({ local: 'super', source: this.pkg(this.modPath.slice(0, -1)), imported: '*', line });
    this.ctx.facts.imports.push({ local: 'self', source: this.pkg(this.modPath), imported: '*', line });
    // struct trước để impl gắn vào.
    for (const s of this.root.descendantsOfType(['struct_item', 'enum_item', 'trait_item', 'union_item'])) if (s) this.collectFields(s);
    this.items(this.root, this.ctx.fileNodeId, '');
  }

  private collectFields(s: SyntaxNode): void {
    const name = s.childForFieldName('name')?.text;
    const body = s.childForFieldName('body');
    if (!name || s.type !== 'struct_item' || !body) return;
    const fields = new Map<string, string>();
    for (const f of namedChildren(body)) {
      const n = f.childForFieldName('name')?.text;
      const t = typeName(f.childForFieldName('type'));
      if (n && t) fields.set(n, t);
    }
    this.structFields.set(name, fields);
  }

  private items(container: SyntaxNode, parentId: string, prefix: string): void {
    for (const item of namedChildren(container)) {
      switch (item.type) {
        case 'use_declaration':
          this.useDecl(item.childForFieldName('argument'), [], startLineOf(item));
          break;
        case 'function_item':
          this.func(item, parentId, prefix, undefined);
          break;
        case 'struct_item':
        case 'enum_item':
        case 'union_item':
        case 'trait_item':
          this.typeItem(item, parentId, prefix);
          break;
        case 'impl_item':
          this.impl(item, parentId, prefix);
          break;
        case 'mod_item': {
          const body = item.childForFieldName('body');
          const name = item.childForFieldName('name')?.text;
          if (body && name) this.items(body, parentId, prefix ? `${prefix}.${name}` : name);
          // `mod routes;` -> tên `routes` trỏ tới module con (file routes.rs hoặc routes/mod.rs).
          else if (name && !prefix) this.ctx.facts.imports.push({ local: name, source: this.pkg([...this.modPath, name]), imported: '*', line: startLineOf(item) });
          break;
        }
        case 'macro_invocation':
          this.macro(item, parentId);
          break;
        case 'const_item':
        case 'static_item':
          this.visit(item.childForFieldName('value'), parentId, new Map(), undefined);
          break;
        default:
          break;
      }
    }
  }

  /** `use crate::a::{self, B as C, d::*}` -> import. */
  private useDecl(node: SyntaxNode | null, base: string[], line: number): void {
    if (!node) return;
    switch (node.type) {
      case 'scoped_identifier':
      case 'identifier':
      case 'crate':
      case 'self':
      case 'super': {
        const parts = [...base, ...node.text.split('::')];
        this.addUse(parts, parts[parts.length - 1] ?? '', line);
        return;
      }
      case 'use_as_clause': {
        const parts = [...base, ...(node.childForFieldName('path')?.text.split('::') ?? [])];
        this.addUse(parts, node.childForFieldName('alias')?.text ?? '', line);
        return;
      }
      case 'scoped_use_list': {
        const path = node.childForFieldName('path');
        const next = path ? [...base, ...path.text.split('::')] : base;
        const list = node.childForFieldName('list');
        for (const c of list ? namedChildren(list) : []) {
          if (c.type === 'self') this.addUse(next, next[next.length - 1] ?? '', line);
          else this.useDecl(c, next, line);
        }
        return;
      }
      case 'use_list':
        for (const c of namedChildren(node)) this.useDecl(c, base, line);
        return;
      case 'use_wildcard': {
        const path = node.namedChildren[0];
        const parts = [...base, ...(path?.text.split('::') ?? [])];
        const pkg = this.modulePath(parts);
        if (pkg) this.ctx.facts.imports.push({ local: '*', source: pkg, imported: '*', line });
        return;
      }
      default:
        return;
    }
  }

  /** Đường dẫn module tuyệt đối của `crate::a::b`, `super::x`, `self::y` (hoặc tên module cấp crate trong main/lib). */
  private modulePath(parts: string[]): string | undefined {
    const [first, ...rest] = parts;
    if (first === 'crate') return this.pkg(rest);
    if (first === 'self') return this.pkg([...this.modPath, ...rest]);
    if (first === 'super') {
      let up = this.modPath.slice(0, -1);
      let r = rest;
      while (r[0] === 'super') {
        up = up.slice(0, -1);
        r = r.slice(1);
      }
      return this.pkg([...up, ...r]);
    }
    if (first && this.isCrateRoot) return this.pkg(parts);
    return undefined;
  }

  private addUse(parts: string[], local: string, line: number): void {
    if (parts.length < 2 || !local || local === 'self') return;
    const pkg = this.modulePath(parts.slice(0, -1));
    const imported = parts[parts.length - 1] ?? '';
    if (pkg) this.ctx.facts.imports.push({ local, source: pkg, imported, line });
    else this.ctx.facts.imports.push({ local, source: parts.slice(0, -1).join('.'), imported, line });
  }

  private typeItem(item: SyntaxNode, parentId: string, prefix: string): void {
    const name = item.childForFieldName('name')?.text;
    if (!name) return;
    const qn = prefix ? `${prefix}.${name}` : name;
    const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: qn, from: item, parentId, doc: docBefore(item) });
    this.classIds.set(name, id);
    // #[diesel(table_name = orders)] / #[sea_orm(table_name = "orders")]
    const attrs = this.attributesBefore(item);
    for (const a of attrs) {
      const m = /\b(diesel|sea_orm|table_name)\b[^\]]*table_name\s*=\s*"?([\w.]+)"?/.exec(a) ?? /\btable_name\s*=\s*"?([\w.]+)"?/.exec(a);
      const table = m ? m[m.length - 1] : undefined;
      if (table) this.ctx.facts.tables.push({ name: table.split('.').pop() ?? table, startLine: startLineOf(item), endLine: endLineOf(item), source: 'orm', classId: id, store: /sea_orm/.test(a) ? 'seaorm' : 'diesel' });
    }
    if (item.type === 'trait_item') {
      const body = item.childForFieldName('body');
      const impl: ImplCtx = { type: qn, parentId: id, fields: new Map() };
      for (const f of body ? namedChildren(body) : []) if (f.type === 'function_item') this.func(f, id, qn, impl);
    }
  }

  private attributesBefore(item: SyntaxNode): string[] {
    const out: string[] = [];
    let cur = item.previousNamedSibling;
    while (cur && (cur.type === 'attribute_item' || cur.type === 'line_comment' || cur.type === 'block_comment')) {
      if (cur.type === 'attribute_item') out.push(cur.text);
      cur = cur.previousNamedSibling;
    }
    return out;
  }

  private impl(item: SyntaxNode, parentId: string, prefix: string): void {
    const type = typeName(item.childForFieldName('type'));
    if (!type) return;
    const qnType = prefix ? `${prefix}.${type}` : type;
    const owner = this.classIds.get(type) ?? parentId;
    const trait = typeName(item.childForFieldName('trait'));
    if (trait && this.classIds.has(type)) {
      const [head, ...path] = trait.split('.');
      if (head) this.ctx.addRef(owner, { head: { type: 'name', name: head }, path }, 'extends', item);
    }
    const impl: ImplCtx = { type: qnType, parentId: owner, fields: this.structFields.get(type) ?? new Map() };
    const body = item.childForFieldName('body');
    for (const f of body ? namedChildren(body) : []) if (f.type === 'function_item') this.func(f, owner, qnType, impl);
  }

  private func(item: SyntaxNode, parentId: string, prefix: string, impl: ImplCtx | undefined): void {
    const name = item.childForFieldName('name')?.text;
    if (!name) return;
    const qn = prefix ? `${prefix}.${name}` : name;
    const id = this.ctx.addSymbol({ kind: impl ? 'method' : 'function', name, qualifiedName: qn, from: item, parentId, doc: docBefore(item) });
    const scope: Scope = new Map();
    const params = item.childForFieldName('parameters');
    for (const p of params ? namedChildren(params) : []) {
      if (p.type !== 'parameter') continue;
      const pat = p.childForFieldName('pattern');
      const n = pat?.type === 'identifier' ? pat.text : pat?.descendantsOfType('identifier')[0]?.text;
      if (n) scope.set(n, typeName(p.childForFieldName('type')));
    }
    if (!this.ctx.isTest) this.attributeRoutes(item, id);
    this.visit(item.childForFieldName('body'), id, scope, impl);
  }

  /** Actix/Rocket: `#[get("/orders/{id}")]`, `#[route("/x", method = "GET")]`. */
  private attributeRoutes(item: SyntaxNode, fnId: string): void {
    let cur = item.previousNamedSibling;
    while (cur && (cur.type === 'attribute_item' || cur.type === 'line_comment' || cur.type === 'block_comment')) {
      const attr = cur.type === 'attribute_item' ? namedChildren(cur).find((c) => c.type === 'attribute') : undefined;
      const name = attr?.namedChildren[0]?.text.split('::').pop() ?? '';
      const tokens = attr?.childForFieldName('arguments');
      const path = tokens ? literalString(tokens.descendantsOfType('string_literal')[0]) : undefined;
      let verb = ROUTE_ATTRS[name];
      if (name === 'route' && tokens) verb = /method\s*=\s*"(\w+)"/.exec(tokens.text)?.[1]?.toUpperCase() ?? 'ANY';
      if (verb && path !== undefined && attr) {
        const qualifiedName = `${verb} ${joinRoutePath(path)}`;
        const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: attr, parentId: fnId });
        this.ctx.addEdge(routeId, fnId, 'handles', attr);
      }
      cur = cur.previousNamedSibling;
    }
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  private macro(node: SyntaxNode, fromId: string): void {
    const name = node.childForFieldName('macro')?.text ?? '';
    const tokens = namedChildren(node).find((c) => c.type === 'token_tree');
    // diesel::table! { orders (id) { ... } }
    if (/(^|::)table$/.test(name) && tokens) {
      const ids = namedChildren(tokens).filter((c) => c.type === 'identifier');
      const table = ids[0]?.text;
      if (table) this.ctx.facts.tables.push({ name: table, startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', store: 'diesel' });
      return;
    }
    // Rocket: routes![a, b] (bên trong mount xử lý riêng). Chuỗi SQL trong query!/query_as!/sqlx::query!
    for (const s of tokens ? tokens.descendantsOfType(['string_literal', 'raw_string_literal']) : []) {
      if (s) this.sql(literalString(s) ?? '', fromId, s);
    }
    // Lời gọi trong macro (vec![f(x)], println!("{}", g())) không được grammar tách thành cây: bỏ qua.
  }

  /** Gốc + đường dẫn của `a::b::c` hoặc `self.x.y`. */
  private pathRef(expr: SyntaxNode, scope: Scope, impl: ImplCtx | undefined): { head: RefHead; path: string[] } | undefined {
    if (expr.type === 'identifier') {
      if (scope.has(expr.text)) {
        const t = scope.get(expr.text);
        return { head: t ? { type: 'typed', typeName: t } : { type: 'local', name: expr.text }, path: [] };
      }
      return { head: { type: 'name', name: expr.text }, path: [] };
    }
    if (expr.type === 'scoped_identifier') {
      const parts = expr.text.replace(/<[^>]*>/g, '').split('::').filter(Boolean);
      const [first, ...rest] = parts;
      if (!first) return undefined;
      if (first === 'Self' && impl) return { head: { type: 'typed', typeName: impl.type }, path: rest };
      return { head: { type: 'name', name: first }, path: rest };
    }
    if (expr.type === 'field_expression') {
      const path: string[] = [];
      let cur: SyntaxNode | null = expr;
      while (cur?.type === 'field_expression') {
        path.unshift(cur.childForFieldName('field')?.text ?? '');
        cur = cur.childForFieldName('value');
      }
      if (cur?.type === 'self' && impl) {
        let t: string | undefined = impl.type;
        // self.repo.save(): kiểu field
        while (t && path.length >= 2 && this.structFields.get(t.split('.').pop() ?? t)?.has(path[0] ?? '')) {
          t = this.structFields.get(t.split('.').pop() ?? t)?.get(path.shift() ?? '');
        }
        return t ? { head: { type: 'typed', typeName: t }, path } : { head: { type: 'unknown' }, path };
      }
      if (cur?.type === 'identifier') {
        const base = this.pathRef(cur, scope, impl);
        return base ? { head: base.head, path: [...base.path, ...path] } : undefined;
      }
      return { head: { type: 'unknown' }, path };
    }
    return undefined;
  }

  private valueType(node: SyntaxNode | null | undefined, scope: Scope, impl: ImplCtx | undefined): string | undefined {
    if (!node) return undefined;
    if (node.type === 'struct_expression') return typeName(node.childForFieldName('name')) ?? node.childForFieldName('name')?.text;
    if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      // Type::new(...) / Type::default()
      if (fn?.type === 'scoped_identifier') {
        const parts = fn.text.split('::');
        const ctor = parts[parts.length - 1] ?? '';
        if (/^(new|default|with_\w+|from_\w+|builder|open|connect)$/.test(ctor) && parts.length >= 2) {
          const t = parts[parts.length - 2] ?? '';
          return t === 'Self' ? impl?.type : /^[A-Z]/.test(t) ? t : undefined;
        }
      }
    }
    if (node.type === 'try_expression' || node.type === 'await_expression') return this.valueType(node.namedChildren[0], scope, impl);
    if (node.type === 'reference_expression') return this.valueType(node.childForFieldName('value'), scope, impl);
    return undefined;
  }

  private visit(node: SyntaxNode | null, fromId: string, scope: Scope, impl: ImplCtx | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'call_expression':
        this.call(node, fromId, scope, impl);
        return;
      case 'let_declaration': {
        const pat = node.childForFieldName('pattern');
        const value = node.childForFieldName('value');
        const n = pat?.type === 'identifier' ? pat.text : pat?.descendantsOfType('identifier')[0]?.text;
        if (n) scope.set(n, typeName(node.childForFieldName('type')) ?? this.valueType(value, scope, impl));
        this.visit(value, fromId, scope, impl);
        return;
      }
      case 'struct_expression': {
        const t = node.childForFieldName('name');
        const name = t?.text.replace(/::/g, '.');
        if (t && name && name !== 'Self') {
          const [head, ...path] = name.split('.');
          if (head) this.ctx.addRef(fromId, { head: { type: 'name', name: head }, path }, 'new', t);
        }
        this.visit(node.childForFieldName('body'), fromId, scope, impl);
        return;
      }
      case 'closure_expression': {
        const inner: Scope = new Map(scope);
        for (const p of node.childForFieldName('parameters')?.descendantsOfType('identifier') ?? []) if (p) inner.set(p.text, undefined);
        this.visit(node.childForFieldName('body'), fromId, inner, impl);
        return;
      }
      case 'macro_invocation':
        this.macro(node, fromId);
        return;
      case 'string_literal':
      case 'raw_string_literal':
        this.sql(literalString(node) ?? '', fromId, node);
        return;
      case 'scoped_identifier': {
        // Diesel: orders::table
        if (node.childForFieldName('name')?.text === 'table') {
          const t = node.childForFieldName('path')?.text.split('::').pop();
          if (t) this.ctx.addDb(fromId, this.dieselWrite(node) ? 'writes' : 'reads', { type: 'table', name: t }, node);
        }
        return;
      }
      case 'function_item':
        // Hàm lồng: lời gọi bên trong thuộc về hàm chứa nó.
        this.visit(node.childForFieldName('body'), fromId, new Map(scope), impl);
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, impl);
    }
  }

  /** `diesel::insert_into(orders::table)`, `update(...)`, `delete(...)`. */
  private dieselWrite(node: SyntaxNode): boolean {
    for (let cur = node.parent; cur && cur.type !== 'function_item'; cur = cur.parent) {
      if (cur.type === 'call_expression' && /(^|::)(insert_into|update|delete|replace_into)$/.test(cur.childForFieldName('function')?.text ?? '')) return true;
    }
    return false;
  }

  private call(call: SyntaxNode, fromId: string, scope: Scope, impl: ImplCtx | undefined): void {
    const fn = call.childForFieldName('function');
    const list = args(call);
    if (!fn) return;
    if (this.router(call, fn, list, fromId, scope, impl)) return;
    let target = fn;
    // Gọi hàm generic: f::<T>(x)
    if (fn.type === 'generic_function') target = fn.childForFieldName('function') ?? fn;
    const ref = this.pathRef(target, scope, impl);
    if (ref && ref.head.type !== 'local') {
      const at = target.type === 'field_expression' ? (target.childForFieldName('field') ?? target) : target;
      if (!(ref.head.type === 'name' && /^(Ok|Err|Some|None|Box|Vec|String|Arc|Rc|drop|panic|format)$/.test(ref.head.name) && ref.path.length === 0)) {
        this.ctx.addRef(fromId, ref, 'call', at);
      }
    }
    this.outbound(call, target, list, fromId);
    if (target.type === 'field_expression') {
      let inner: SyntaxNode | null = target.childForFieldName('value');
      while (inner?.type === 'field_expression') inner = inner.childForFieldName('value');
      if (inner && inner.type !== 'identifier' && inner.type !== 'self') this.visit(inner, fromId, scope, impl);
    }
    for (const a of list) {
      if (a.type === 'identifier' && !scope.has(a.text) && /^[a-z_]/.test(a.text)) {
        this.ctx.addRef(fromId, { head: { type: 'name', name: a.text }, path: [] }, 'callback', a);
      } else this.visit(a, fromId, scope, impl);
    }
  }

  /**
   * Router Axum/Actix/Rocket. Trả về true nếu đã xử lý lời gọi (và các đối số).
   * - `.route("/x", get(a).post(b))` (Axum), `.route("/x", web::get().to(h))` (Actix)
   * - `.nest("/api", sub())` / `web::scope("/api").service(f)` / `.mount("/api", routes![a])`: tiền tố.
   */
  private router(call: SyntaxNode, fn: SyntaxNode, list: SyntaxNode[], fromId: string, scope: Scope, impl: ImplCtx | undefined): boolean {
    if (fn.type !== 'field_expression' || this.ctx.isTest) return false;
    const method = fn.childForFieldName('field')?.text ?? '';
    const recv = fn.childForFieldName('value');
    const path = literalString(list[0]);
    const prefix = () => joinRoutePath(...this.prefixStack, this.scopePrefix(recv));
    if (method === 'route' && path !== undefined && list[1]) {
      if (recv) this.visit(recv, fromId, scope, impl);
      for (const [verb, handler] of this.methodRouter(list[1])) {
        const qualifiedName = `${verb} ${joinRoutePath(prefix(), path)}`;
        const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: call, parentId: fromId });
        if (handler.type === 'identifier' || handler.type === 'scoped_identifier') {
          const ref = this.pathRef(handler, scope, impl);
          if (ref) this.ctx.addRef(routeId, ref, 'handler', handler);
        } else this.visit(handler, routeId, scope, impl);
      }
      return true;
    }
    if ((method === 'nest' || method === 'mount' || method === 'nest_service') && path !== undefined && list[1]) {
      if (recv) this.visit(recv, fromId, scope, impl);
      this.mountArg(list[1], joinRoutePath(prefix(), path), fromId, scope, impl);
      return true;
    }
    if (method === 'service' && list[0]) {
      const p = this.scopePrefix(recv);
      if (recv) this.visit(recv, fromId, scope, impl);
      this.mountArg(list[0], joinRoutePath(...this.prefixStack, p), fromId, scope, impl);
      return true;
    }
    return false;
  }

  /** Tiền tố `web::scope("/api")` ở gốc chuỗi gọi. */
  private scopePrefix(recv: SyntaxNode | null): string {
    let cur = recv;
    while (cur?.type === 'call_expression') {
      const f = cur.childForFieldName('function');
      if (f && /(^|::)scope$/.test(f.text)) return literalString(args(cur)[0]) ?? '';
      cur = f?.type === 'field_expression' ? f.childForFieldName('value') : null;
    }
    return '';
  }

  /** Đối số của nest/service/mount: router lồng tại chỗ, hàm trả về router, `routes![a, b]`, hoặc handler. */
  private mountArg(arg: SyntaxNode, prefix: string, fromId: string, scope: Scope, impl: ImplCtx | undefined): void {
    const line = startLineOf(arg);
    const mountFn = (target: SyntaxNode) => {
      const parts = target.text.split('::');
      const name = parts[parts.length - 1] ?? '';
      if (parts.length === 1) this.ctx.facts.mounts.push({ prefix, samePackage: true, fn: name, line });
      else this.ctx.facts.mounts.push({ prefix, local: parts[0] ?? '', fn: name, line });
    };
    if (arg.type === 'identifier' || arg.type === 'scoped_identifier') {
      mountFn(arg);
      return;
    }
    if (arg.type === 'macro_invocation' && /(^|::)routes$/.test(arg.childForFieldName('macro')?.text ?? '')) {
      const tokens = namedChildren(arg).find((c) => c.type === 'token_tree');
      for (const id of tokens ? namedChildren(tokens).filter((c) => c.type === 'identifier') : []) mountFn(id);
      return;
    }
    if (arg.type === 'call_expression') {
      const f = arg.childForFieldName('function');
      // sub() -> route trong hàm sub nhận tiền tố
      if (f && (f.type === 'identifier' || f.type === 'scoped_identifier') && args(arg).length === 0 && !/(^|::)(new|scope)$/.test(f.text)) {
        mountFn(f);
        this.call(arg, fromId, scope, impl);
        return;
      }
    }
    // Router lồng viết tại chỗ.
    this.prefixStack.push(prefix);
    this.visit(arg, fromId, scope, impl);
    this.prefixStack.pop();
  }

  /** `get(a).post(b)` -> [['GET', a], ['POST', b]]; `web::get().to(h)` -> [['GET', h]]. */
  private methodRouter(node: SyntaxNode): [string, SyntaxNode][] {
    const out: [string, SyntaxNode][] = [];
    let cur: SyntaxNode | null = node;
    while (cur?.type === 'call_expression') {
      const f: SyntaxNode | null = cur.childForFieldName('function');
      const a = args(cur);
      if (f?.type === 'field_expression') {
        const m = f.childForFieldName('field')?.text ?? '';
        if (m === 'to' && a[0]) {
          const verbCall = f.childForFieldName('value');
          const vf = verbCall?.type === 'call_expression' ? verbCall.childForFieldName('function')?.text.split('::').pop() : undefined;
          out.push([vf && AXUM_METHODS.has(vf) ? vf.toUpperCase() : 'ANY', a[0]]);
          return out;
        }
        if (AXUM_METHODS.has(m) && a[0]) out.push([m === 'any' ? 'ANY' : m.toUpperCase(), a[0]]);
        cur = f.childForFieldName('value');
      } else {
        const m = f?.text.split('::').pop() ?? '';
        if (AXUM_METHODS.has(m) && a[0]) out.push([m === 'any' ? 'ANY' : m.toUpperCase(), a[0]]);
        cur = null;
      }
    }
    return out.reverse();
  }

  /** reqwest: `client.get(url)`, `reqwest::get(url)`. */
  private outbound(call: SyntaxNode, fn: SyntaxNode, list: SyntaxNode[], fromId: string): void {
    let method: string | undefined;
    if (fn.type === 'field_expression') {
      const m = fn.childForFieldName('field')?.text ?? '';
      const recv = fn.childForFieldName('value')?.text ?? '';
      if (HTTP_VERBS.has(m) && /(client|http|reqwest)$/i.test(recv)) method = m.toUpperCase();
    } else if (fn.type === 'scoped_identifier' && /^reqwest::(get|post)$/.test(fn.text)) {
      method = fn.text.split('::').pop()?.toUpperCase();
    }
    const url = method ? urlOf(list[0]) : undefined;
    if (method && url) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: { method, ...url } });
  }
}

export const rustAdapter: LanguageAdapter = {
  id: 'rust',
  extensions: ['.rs'],
  grammarFor: () => 'tree-sitter-rust.wasm',
  extract(root, ctx) {
    new RustWalker(ctx, root).run();
  },
};

