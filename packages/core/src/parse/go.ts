import { posix } from 'node:path';
import { namedChildren, startLineOf, endLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { docBefore, literalString, templatePath } from './common.js';
import type { OutboundFact, Ref, RefHead } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import { pluralize, snakeCase } from './tsDb.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Go: hàm, method (receiver), struct/interface; package = thư mục.
 * Route: net/http (`HandleFunc`, mẫu `"GET /x"` của Go 1.22), Gin, Echo, Fiber, Chi (`Route`), gorilla/mux (`.Methods`),
 * kể cả nhóm `r.Group("/api")`. DB: SQL trong chuỗi, GORM (model struct, `TableName()`, `db.Find(&x)`, `db.Table("x")`).
 */

const BUILTINS = new Set([
  'append', 'cap', 'clear', 'close', 'complex', 'copy', 'delete', 'imag', 'len', 'make', 'max', 'min', 'new', 'panic',
  'print', 'println', 'real', 'recover', 'string', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16',
  'uint32', 'uint64', 'uintptr', 'float32', 'float64', 'byte', 'rune', 'bool', 'error', 'any',
]);

/** Method đăng ký route -> verb. `ANY` khi không rõ method. */
const ROUTE_METHODS: Record<string, string> = {
  GET: 'GET', POST: 'POST', PUT: 'PUT', DELETE: 'DELETE', PATCH: 'PATCH', HEAD: 'HEAD', OPTIONS: 'OPTIONS', Any: 'ANY',
  Get: 'GET', Post: 'POST', Put: 'PUT', Delete: 'DELETE', Patch: 'PATCH', Head: 'HEAD', Options: 'OPTIONS', All: 'ANY',
  HandleFunc: 'ANY', Handle: 'ANY', Match: 'ANY',
};
const GROUP_METHODS = new Set(['Group', 'Route', 'PathPrefix', 'Prefix']);

const GORM_READS = new Set(['Find', 'First', 'Last', 'Take', 'Scan', 'Count', 'Pluck', 'FindInBatches', 'FirstOrInit']);
const GORM_WRITES = new Set(['Create', 'CreateInBatches', 'Save', 'Update', 'Updates', 'UpdateColumn', 'UpdateColumns', 'Delete', 'FirstOrCreate']);

const HTTP_CLIENT_FNS: Record<string, string> = { Get: 'GET', Post: 'POST', Head: 'HEAD', PostForm: 'POST' };

type Scope = Map<string, string | undefined>;

function typeName(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'type_identifier':
      return node.text;
    case 'pointer_type':
    case 'slice_type':
    case 'array_type':
    case 'parenthesized_type':
      return typeName(node.namedChildren[node.namedChildren.length - 1]);
    case 'qualified_type': {
      const pkg = node.childForFieldName('package')?.text;
      const name = node.childForFieldName('name')?.text;
      return pkg && name ? `${pkg}.${name}` : undefined;
    }
    case 'generic_type':
      return typeName(node.childForFieldName('type'));
    default:
      return undefined;
  }
}

function args(call: SyntaxNode): SyntaxNode[] {
  const a = call.childForFieldName('arguments');
  return a ? namedChildren(a).filter((c) => c.type !== 'comment') : [];
}

/** Chuỗi literal hoặc mẫu đường dẫn từ `base + "/x"`, `fmt.Sprintf("%s/x/%d", ...)`. */
function urlOf(node: SyntaxNode | undefined): { path: string; prefixUnknown: boolean } | undefined {
  if (!node) return undefined;
  const lit = literalString(node);
  if (lit !== undefined) return templatePath(lit, /%[-+#0-9.]*[a-zA-Z]/);
  if (node.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+') {
    const right = literalString(node.childForFieldName('right'));
    if (right?.startsWith('/')) return { path: right, prefixUnknown: true };
  }
  if (node.type === 'call_expression' && node.childForFieldName('function')?.text === 'fmt.Sprintf') {
    const fmt = literalString(args(node)[0]);
    if (fmt !== undefined) return templatePath(fmt, /%[-+#0-9.]*[a-zA-Z]/);
  }
  return undefined;
}

class GoWalker {
  private readonly imports = new Map<string, string>();
  private readonly classIds = new Map<string, string>();
  private readonly structFields = new Map<string, Map<string, string>>();
  private readonly tableNames = new Map<string, string>();
  private readonly usesGorm: boolean;
  /** Biến router -> tiền tố đường dẫn (`api := r.Group("/api")`). */
  private prefixes = new Map<string, string>();
  /** Tên đầy đủ của hàm đang duyệt (để ghép mount nhiều tầng). */
  private currentFn: string | undefined;

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {
    for (const spec of root.descendantsOfType('import_spec')) {
      if (!spec) continue;
      const path = literalString(spec.childForFieldName('path'));
      if (path === undefined) continue;
      const alias = spec.childForFieldName('name')?.text;
      const segs = path.split('/');
      let local = segs[segs.length - 1] ?? path;
      if (/^v\d+$/.test(local) && segs.length > 1) local = segs[segs.length - 2] ?? local;
      local = local.replace(/^go-/, '').replace(/[.-]go$/, '').replace(/[^\w]/g, '');
      if (alias === '_') local = '';
      else if (alias === '.') local = '*';
      else if (alias) local = alias;
      if (local && local !== '*') this.imports.set(local, path);
      ctx.facts.imports.push({ local, source: path, imported: '*', line: startLineOf(spec) });
    }
    this.usesGorm = [...this.imports.values()].some((p) => p === 'gorm.io/gorm' || p === 'github.com/jinzhu/gorm');
  }

  run(): void {
    const dir = posix.dirname(this.ctx.file);
    this.ctx.facts.package = dir;
    // TableName() string { return "x" } của GORM.
    for (const m of this.root.descendantsOfType('method_declaration')) {
      if (m?.childForFieldName('name')?.text !== 'TableName') continue;
      const recv = this.receiverType(m);
      const ret = m.childForFieldName('body')?.descendantsOfType('return_statement')[0];
      const value = ret ? literalString(ret.descendantsOfType(['interpreted_string_literal', 'raw_string_literal'])[0]) : undefined;
      if (recv && value) this.tableNames.set(recv, value);
    }
    // Khai báo kiểu trước, để method trong file gắn vào struct.
    for (const decl of namedChildren(this.root)) if (decl.type === 'type_declaration') this.typeDeclaration(decl);
    for (const decl of namedChildren(this.root)) {
      if (decl.type === 'function_declaration') this.func(decl);
      else if (decl.type === 'method_declaration') this.method(decl);
      else if (decl.type === 'var_declaration' || decl.type === 'const_declaration') this.visit(decl, this.ctx.fileNodeId, new Map());
    }
  }

  private receiverType(m: SyntaxNode): string | undefined {
    const recv = m.childForFieldName('receiver');
    const p = recv ? namedChildren(recv).find((c) => c.type === 'parameter_declaration') : undefined;
    return typeName(p?.childForFieldName('type'));
  }

  private typeDeclaration(decl: SyntaxNode): void {
    for (const spec of namedChildren(decl)) {
      if (spec.type !== 'type_spec') continue;
      const name = spec.childForFieldName('name')?.text;
      const type = spec.childForFieldName('type');
      if (!name || !type || (type.type !== 'struct_type' && type.type !== 'interface_type')) continue;
      const anchor = namedChildren(decl).length === 1 ? decl : spec;
      const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: name, from: anchor, parentId: this.ctx.fileNodeId, doc: docBefore(anchor) });
      this.classIds.set(name, id);
      if (type.type !== 'struct_type') continue;
      const fields = new Map<string, string>();
      let isModel = false;
      for (const f of type.descendantsOfType('field_declaration')) {
        if (!f) continue;
        const ft = typeName(f.childForFieldName('type'));
        const names = namedChildren(f).filter((c) => c.type === 'field_identifier');
        if (ft) for (const n of names) fields.set(n.text, ft);
        if (names.length === 0 && ft) {
          // Nhúng struct: method của nó được "kế thừa".
          this.ctx.addRef(id, { head: { type: 'name', name: ft.split('.')[0] ?? ft }, path: ft.split('.').slice(1) }, 'extends', f);
          if (ft === 'gorm.Model') isModel = true;
        }
        if (/gorm:"/.test(f.childForFieldName('tag')?.text ?? '')) isModel = true;
      }
      this.structFields.set(name, fields);
      if (this.usesGorm && (isModel || this.tableNames.has(name))) {
        this.ctx.facts.tables.push({
          name: this.tableNames.get(name) ?? pluralize(snakeCase(name)),
          startLine: startLineOf(anchor),
          endLine: endLineOf(anchor),
          source: 'orm',
          classId: id,
          store: 'gorm',
        });
      }
    }
  }

  private func(decl: SyntaxNode): void {
    const name = decl.childForFieldName('name')?.text;
    if (!name) return;
    const id = this.ctx.addSymbol({ kind: 'function', name, qualifiedName: name, from: decl, parentId: this.ctx.fileNodeId, doc: docBefore(decl) });
    const scope: Scope = new Map();
    this.params(decl.childForFieldName('parameters'), scope);
    this.prefixes = new Map();
    this.currentFn = name;
    this.visit(decl.childForFieldName('body'), id, scope);
    this.currentFn = undefined;
  }

  private method(decl: SyntaxNode): void {
    const name = decl.childForFieldName('name')?.text;
    const recvType = this.receiverType(decl);
    if (!name || !recvType) return;
    const id = this.ctx.addSymbol({
      kind: 'method',
      name,
      qualifiedName: `${recvType}.${name}`,
      from: decl,
      parentId: this.classIds.get(recvType) ?? this.ctx.fileNodeId,
      doc: docBefore(decl),
    });
    const scope: Scope = new Map();
    this.params(decl.childForFieldName('receiver'), scope);
    this.params(decl.childForFieldName('parameters'), scope);
    this.prefixes = new Map();
    this.currentFn = `${recvType}.${name}`;
    this.visit(decl.childForFieldName('body'), id, scope);
    this.currentFn = undefined;
  }

  private params(list: SyntaxNode | null, scope: Scope): void {
    for (const p of list ? namedChildren(list) : []) {
      if (p.type !== 'parameter_declaration' && p.type !== 'variadic_parameter_declaration') continue;
      const t = typeName(p.childForFieldName('type'));
      for (const n of namedChildren(p)) if (n.type === 'identifier') scope.set(n.text, t);
    }
  }

  /** Kiểu của biểu thức khởi tạo: `&T{}`, `T{}`, `new(T)`. */
  private valueType(node: SyntaxNode | undefined, scope: Scope): string | undefined {
    if (!node) return undefined;
    if (node.type === 'unary_expression') return this.valueType(node.childForFieldName('operand') ?? undefined, scope);
    if (node.type === 'composite_literal') return typeName(node.childForFieldName('type'));
    if (node.type === 'identifier') return scope.get(node.text);
    if (node.type === 'call_expression' && node.childForFieldName('function')?.text === 'new') return typeName(args(node)[0]);
    return undefined;
  }

  private visit(node: SyntaxNode | null, fromId: string, scope: Scope): void {
    if (!node) return;
    switch (node.type) {
      case 'call_expression':
        this.call(node, fromId, scope);
        return;
      case 'short_var_declaration':
      case 'assignment_statement': {
        const left = namedChildren(node.childForFieldName('left') ?? node).filter((c) => c.type === 'identifier');
        const right = namedChildren(node.childForFieldName('right') ?? node);
        left.forEach((l, i) => {
          const r = right[i];
          if (node.type === 'short_var_declaration') scope.set(l.text, this.valueType(r, scope));
          // api := r.Group("/api")
          if (r?.type === 'call_expression') {
            const fn = r.childForFieldName('function');
            const method = fn?.type === 'selector_expression' ? fn.childForFieldName('field')?.text : undefined;
            const prefix = literalString(args(r)[0]);
            if (fn && method && GROUP_METHODS.has(method) && prefix?.startsWith('/')) {
              this.prefixes.set(l.text, joinRoutePath(this.prefixOf(fn.childForFieldName('operand')), prefix));
            }
          }
        });
        for (const r of right) this.visit(r, fromId, scope);
        return;
      }
      case 'var_spec': {
        const t = typeName(node.childForFieldName('type'));
        const values = node.childForFieldName('value');
        const vals = values ? namedChildren(values) : [];
        namedChildren(node)
          .filter((c) => c.type === 'identifier')
          .forEach((n, i) => scope.set(n.text, t ?? this.valueType(vals[i], scope)));
        if (values) this.visit(values, fromId, scope);
        return;
      }
      case 'composite_literal': {
        const t = node.childForFieldName('type');
        const r = this.typeRef(t);
        if (r && t) this.ctx.addRef(fromId, r, 'new', t);
        this.visit(node.childForFieldName('body'), fromId, scope);
        return;
      }
      case 'func_literal': {
        const inner: Scope = new Map(scope);
        this.params(node.childForFieldName('parameters'), inner);
        this.visit(node.childForFieldName('body'), fromId, inner);
        return;
      }
      case 'interpreted_string_literal':
      case 'raw_string_literal':
        this.sql(literalString(node) ?? '', fromId, node);
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope);
    }
  }

  private typeRef(t: SyntaxNode | null): Ref | undefined {
    const name = typeName(t);
    if (!name || BUILTINS.has(name)) return undefined;
    const [head, ...path] = name.split('.');
    return head ? { head: { type: 'name', name: head }, path } : undefined;
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  private prefixOf(recv: SyntaxNode | null): string {
    return recv?.type === 'identifier' ? (this.prefixes.get(recv.text) ?? '') : '';
  }

  private makeRef(expr: SyntaxNode | null, scope: Scope): { ref: Ref; at: SyntaxNode } | undefined {
    if (!expr) return undefined;
    const path: string[] = [];
    let cur: SyntaxNode | null = expr;
    let at: SyntaxNode = expr;
    while (cur?.type === 'selector_expression') {
      const field = cur.childForFieldName('field');
      if (!field) return undefined;
      if (path.length === 0) at = field;
      path.unshift(field.text);
      cur = cur.childForFieldName('operand');
    }
    if (!cur) return undefined;
    let head: RefHead;
    if (cur.type === 'identifier') {
      const name = cur.text;
      if (scope.has(name)) {
        let t = scope.get(name);
        // s.repo.Save(): kiểu của field repo trong struct cùng file.
        while (t && path.length >= 2 && this.structFields.get(t)?.has(path[0] ?? '')) {
          t = this.structFields.get(t)?.get(path.shift() ?? '');
        }
        head = t ? { type: 'typed', typeName: t } : { type: 'local', name };
      } else if (BUILTINS.has(name) && path.length === 0) head = { type: 'global', name };
      else head = { type: 'name', name };
    } else head = { type: 'unknown' };
    return { ref: { head, path }, at };
  }

  private call(call: SyntaxNode, fromId: string, scope: Scope): void {
    const fn = call.childForFieldName('function');
    const list = args(call);
    if (!this.ctx.isTest && this.route(call, fn, list, fromId, scope)) return;
    if (!this.ctx.isTest) this.mount(call, fn, list);
    const r = this.makeRef(fn, scope);
    if (r && !(r.ref.head.type === 'global')) this.ctx.addRef(fromId, r.ref, 'call', r.at);
    if (this.usesGorm) this.gorm(call, fn, list, fromId, scope);
    this.outbound(call, fn, list, fromId);
    // Phần trong callee: a().b() -> a()
    let obj = fn;
    while (obj?.type === 'selector_expression') obj = obj.childForFieldName('operand');
    if (obj && obj.type !== 'identifier') this.visit(obj, fromId, scope);
    for (const a of list) {
      if ((a.type === 'identifier' && !scope.has(a.text)) || (a.type === 'selector_expression' && !a.text.includes('('))) {
        const ar = this.makeRef(a, scope);
        if (ar && ar.ref.head.type !== 'local' && ar.ref.head.type !== 'global') this.ctx.addRef(fromId, ar.ref, 'callback', ar.at);
        if (a.type === 'selector_expression') this.visit(a.childForFieldName('operand'), fromId, scope);
      } else this.visit(a, fromId, scope);
    }
  }

  /** Đăng ký route: `r.GET("/x", h)`, `http.HandleFunc("GET /x", h)`, `r.HandleFunc("/x", h).Methods("POST")`. */
  private route(call: SyntaxNode, fn: SyntaxNode | null, list: SyntaxNode[], fromId: string, scope: Scope): boolean {
    if (fn?.type !== 'selector_expression') return false;
    const method = fn.childForFieldName('field')?.text ?? '';
    const recv = fn.childForFieldName('operand');
    const first = literalString(list[0]);
    // chi: r.Route("/api", func(r chi.Router) { ... })
    if (method === 'Route' && first?.startsWith('/') && list[1]?.type === 'func_literal') {
      const inner = list[1];
      const saved = new Map(this.prefixes);
      const param = inner.childForFieldName('parameters')?.descendantsOfType('identifier')[0]?.text;
      if (param) this.prefixes.set(param, joinRoutePath(this.prefixOf(recv), first));
      this.visit(inner, fromId, scope);
      this.prefixes = saved;
      return true;
    }
    let verb = ROUTE_METHODS[method];
    if (!verb || first === undefined || list.length < 2) return false;
    let path = first;
    let handlers = list.slice(1);
    if (method === 'Handle' && /^[A-Z]+$/.test(first) && literalString(list[1])?.startsWith('/')) {
      // gin r.Handle("GET", "/x", h)
      verb = first;
      path = literalString(list[1]) ?? '';
      handlers = list.slice(2);
    }
    const pattern = /^([A-Z]+)\s+(\/.*)$/.exec(path);
    if (pattern?.[1] && pattern[2]) {
      verb = pattern[1];
      path = pattern[2];
    }
    if (!path.startsWith('/') || handlers.length === 0) return false;
    // gorilla/mux: .Methods("GET")
    const parentSel = call.parent;
    if (parentSel?.type === 'selector_expression' && parentSel.childForFieldName('field')?.text === 'Methods' && parentSel.parent?.type === 'call_expression') {
      const m = literalString(args(parentSel.parent)[0]);
      if (m) verb = m.toUpperCase();
    }
    const qualifiedName = `${verb} ${joinRoutePath(this.prefixOf(recv), path)}`;
    const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: call, parentId: fromId });
    handlers.forEach((h, i) => {
      const role = i === handlers.length - 1 ? 'handler' : 'middleware';
      if (h.type === 'identifier' || h.type === 'selector_expression') {
        const r = this.makeRef(h, scope);
        if (r) this.ctx.addRef(routeId, r.ref, role, r.at);
      } else this.visit(h, routeId, scope);
    });
    return true;
  }

  /** Tiền tố của tham số router: `v1.Group("/users")` hoặc biến nhóm đã biết. */
  private groupPrefix(a: SyntaxNode): string | undefined {
    if (a.type === 'identifier') return this.prefixes.get(a.text);
    if (a.type !== 'call_expression') return undefined;
    const fn = a.childForFieldName('function');
    const method = fn?.type === 'selector_expression' ? fn.childForFieldName('field')?.text : undefined;
    const lit = literalString(args(a)[0]);
    if (!fn || !method || !GROUP_METHODS.has(method) || !lit?.startsWith('/')) return undefined;
    return joinRoutePath(this.prefixOf(fn.childForFieldName('operand')), lit);
  }

  /** `users.UsersRegister(v1.Group("/users"))`: route trong hàm đó nhận tiền tố. */
  private mount(call: SyntaxNode, fn: SyntaxNode | null, list: SyntaxNode[]): void {
    let prefix: string | undefined;
    for (const a of list) prefix ??= this.groupPrefix(a);
    if (!prefix || !fn) return;
    const line = startLineOf(call);
    const within = this.currentFn !== undefined ? { within: this.currentFn } : {};
    if (fn.type === 'identifier') this.ctx.facts.mounts.push({ prefix, samePackage: true, fn: fn.text, line, ...within });
    else if (fn.type === 'selector_expression') {
      const pkg = fn.childForFieldName('operand');
      const name = fn.childForFieldName('field')?.text;
      if (pkg?.type === 'identifier' && name && this.imports.has(pkg.text)) this.ctx.facts.mounts.push({ prefix, local: pkg.text, fn: name, line, ...within });
    }
  }

  /** GORM: `db.Where(...).Find(&orders)`, `db.Model(&Order{}).Update(...)`, `db.Table("orders").Count(&n)`. */
  private gorm(call: SyntaxNode, fn: SyntaxNode | null, list: SyntaxNode[], fromId: string, scope: Scope): void {
    if (fn?.type !== 'selector_expression') return;
    const op = fn.childForFieldName('field')?.text ?? '';
    const access = GORM_READS.has(op) ? 'reads' : GORM_WRITES.has(op) ? 'writes' : undefined;
    if (!access) return;
    // Model hay Table trong chuỗi gọi phía trước được ưu tiên.
    let cur = fn.childForFieldName('operand');
    while (cur?.type === 'call_expression') {
      const inner = cur.childForFieldName('function');
      const m = inner?.type === 'selector_expression' ? inner.childForFieldName('field')?.text : undefined;
      if (m === 'Table') {
        const name = literalString(args(cur)[0]);
        if (name) return this.ctx.addDb(fromId, access, { type: 'collection', name, store: 'gorm' }, call);
      }
      if (m === 'Model') {
        const t = this.valueType(args(cur)[0], scope);
        if (t) return this.ctx.addDb(fromId, access, { type: 'model', ref: { head: { type: 'typed', typeName: t }, path: [] } }, call);
      }
      cur = inner?.type === 'selector_expression' ? inner.childForFieldName('operand') : null;
    }
    const t = this.valueType(list[0], scope);
    if (t) this.ctx.addDb(fromId, access, { type: 'model', ref: { head: { type: 'typed', typeName: t }, path: [] } }, call);
  }

  /** Lời gọi HTTP ra ngoài: `http.Get(url)`, `http.NewRequest("POST", url, body)`, resty `client.R().Get(url)`. */
  private outbound(call: SyntaxNode, fn: SyntaxNode | null, list: SyntaxNode[], fromId: string): void {
    if (fn?.type !== 'selector_expression') return;
    const op = fn.childForFieldName('field')?.text ?? '';
    const recv = fn.childForFieldName('operand')?.text ?? '';
    let out: OutboundFact['http'] | undefined;
    if (recv === 'http' && HTTP_CLIENT_FNS[op]) {
      const url = urlOf(list[0]);
      if (url) out = { method: HTTP_CLIENT_FNS[op] ?? 'GET', ...url };
    } else if (recv === 'http' && (op === 'NewRequest' || op === 'NewRequestWithContext')) {
      const off = op === 'NewRequest' ? 0 : 1;
      const method = literalString(list[off]);
      const url = urlOf(list[off + 1]);
      if (method && url) out = { method: method.toUpperCase(), ...url };
    } else if (/\.R\(\)$/.test(recv) && ROUTE_METHODS[op] && op !== 'HandleFunc' && op !== 'Handle') {
      const url = urlOf(list[0]);
      if (url) out = { method: ROUTE_METHODS[op] ?? 'GET', ...url };
    }
    if (out) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: out });
  }
}

export const goAdapter: LanguageAdapter = {
  id: 'go',
  extensions: ['.go'],
  grammarFor: () => 'tree-sitter-go.wasm',
  extract(root, ctx) {
    new GoWalker(ctx, root).run();
  },
};
