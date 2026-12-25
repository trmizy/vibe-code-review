import { namedChildren, type ExtractContext, type LanguageAdapter, startLineOf, endLineOf } from './adapter.js';
import { docBefore, templatePath } from './common.js';
import type { OutboundFact, Ref, RefHead } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Swift: struct/class/enum/actor/protocol, `extension` (kể cả ở file khác), hàm, method, `init`, property.
 * Package = module SwiftPM (`Sources/<X>/`, `Tests/<X>/`); mọi file cùng module nhìn thấy nhau; `import X` mở module X.
 * Route: Vapor (`app.get("a", ":id", use: h)`, `grouped`, `group { }`, `RouteCollection.boot` + `register(collection:)`),
 * Hummingbird (cùng kiểu `router.get`). DB: Fluent (`static let schema`, `X.query(on:)`, `x.save(on:)`), SwiftData
 * (`@Model`, `@Query`, `context.insert`), GRDB (record + `fetchAll(db)`), SQL trong chuỗi.
 * Ra ngoài: URLSession (`URL(string:)`, `URLRequest` + `httpMethod`), Alamofire, Vapor `client`, XCTVapor `app.test(.GET, "x")`.
 */

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const BUILDER_TYPES = /^(RoutesBuilder|Application|Routes|Router|RouterGroup|RouterMethods)$/;
const BUILDER_NAMES = /^(app|routes|router|application)$/;
const FLUENT_WRITES = new Set(['delete', 'update', 'create', 'set', 'forceDelete', 'restore']);
const INSTANCE_WRITES = new Set(['save', 'create', 'update', 'delete', 'insert', 'upsert', 'forceDelete', 'restore']);
const GRDB_READS = new Set(['fetchAll', 'fetchOne', 'fetchCount', 'fetchSet', 'fetchCursor', 'exists']);
const GRDB_WRITES = new Set(['deleteAll', 'updateAll', 'deleteOne']);
const GRDB_BASES = /^(FetchableRecord|PersistableRecord|MutablePersistableRecord|TableRecord|EncodableRecord|Record)$/;
const SESSION_CALLS = new Set(['data', 'dataTask', 'upload', 'uploadTask', 'download', 'downloadTask', 'bytes']);
const SWIFT_GLOBALS = new Set(['print', 'debugPrint', 'dump', 'fatalError', 'precondition', 'preconditionFailure', 'assert', 'assertionFailure', 'min', 'max', 'abs', 'zip', 'stride', 'type', 'withExtendedLifetime', 'repeatElement', 'sequence', 'swap', 'withUnsafePointer', 'withUnsafeMutablePointer', 'withCheckedContinuation', 'withCheckedThrowingContinuation', 'withTaskGroup', 'withThrowingTaskGroup']);
const PLACEHOLDER = /\{p\}/;

type Scope = Map<string, string | undefined>;

interface TypeInfo {
  members: Set<string>;
  fields: Map<string, string>;
  /** Hằng chuỗi: `let blogPostsPath = "posts"` (dùng làm phần đường dẫn route). */
  consts: Map<string, string>;
}

interface Owner {
  qn: string;
  /** Node class trong file này, hoặc node file (extension của kiểu khai báo ở file khác). */
  id: string;
  info: TypeInfo;
}

interface UrlInfo {
  path: string;
  prefixUnknown: boolean;
  method: string;
}

/** Trạng thái theo hàm: biến giữ nhóm route (tiền tố) và biến giữ URL/URLRequest. */
interface FnState {
  id: string;
  qn: string;
  builders: Map<string, string>;
  urls: Map<string, UrlInfo>;
  consts: Map<string, string>;
}

const field = (n: SyntaxNode | null | undefined, name: string): SyntaxNode | undefined => n?.childForFieldName(name) ?? undefined;

/** Bỏ `try`, `await`, `x!`, `x?` để tới biểu thức thật. */
function unwrap(n: SyntaxNode | null | undefined): SyntaxNode | undefined {
  let cur = n ?? undefined;
  for (let i = 0; cur && i < 10; i++) {
    if (cur.type === 'try_expression' || cur.type === 'await_expression') cur = field(cur, 'expr') ?? namedChildren(cur).pop();
    else if (cur.type === 'postfix_expression' && /^[!?]$/.test(field(cur, 'operation')?.text ?? '')) cur = field(cur, 'target');
    else if (cur.type === 'optional_chaining_expression' || cur.type === 'forced_unwrap_expression') cur = namedChildren(cur)[0];
    else break;
  }
  return cur;
}

/** Tên kiểu: `Foo`, `A.B`, `Foo?`, `Foo!` (bỏ tham số kiểu); mảng/hàm -> undefined. */
function typeName(n: SyntaxNode | null | undefined): string | undefined {
  if (!n) return undefined;
  if (n.type === 'optional_type' || n.type === 'implicitly_unwrapped_type' || n.type === 'type_annotation') return typeName(field(n, 'wrapped') ?? field(n, 'name') ?? namedChildren(n)[0]);
  if (n.type !== 'user_type') return undefined;
  const ids = namedChildren(n).filter((c) => c.type === 'type_identifier').map((c) => c.text);
  return ids.length > 0 ? ids.join('.') : undefined;
}

/** Phần tử của mảng `[Todo]` (dùng cho `@Query var todos: [Todo]`). */
function elementType(n: SyntaxNode | null | undefined): string | undefined {
  if (!n) return undefined;
  if (n.type === 'type_annotation') return elementType(field(n, 'name') ?? namedChildren(n)[0]);
  if (n.type === 'array_type') return typeName(field(n, 'element') ?? namedChildren(n)[0]);
  return typeName(n);
}

/** Chuỗi Swift: phần văn bản, phần nội suy thành `{p}`. */
function stringParts(n: SyntaxNode | null | undefined): { text: string; interp: boolean } | undefined {
  if (!n || !/^(line_string_literal|multi_line_string_literal|raw_string_literal)$/.test(n.type)) return undefined;
  let text = '';
  let interp = false;
  const kids = namedChildren(n);
  if (kids.length === 0) return { text: n.text.replace(/^#*"""|"""#*$/g, '').replace(/^#*"|"#*$/g, ''), interp: false };
  for (const k of kids) {
    if (k.type === 'interpolated_expression') {
      text += '{p}';
      interp = true;
    } else if (k.type === 'str_escaped_char') text += k.text === '\\n' ? '\n' : k.text === '\\t' ? '\t' : k.text.slice(1);
    else text += k.text;
  }
  return { text, interp };
}

function constString(n: SyntaxNode | null | undefined): string | undefined {
  const s = stringParts(unwrap(n));
  return s && !s.interp ? s.text : undefined;
}

interface CallParts {
  fn: SyntaxNode;
  args: SyntaxNode[];
  lambdas: SyntaxNode[];
}

function callParts(call: SyntaxNode): CallParts | undefined {
  const kids = namedChildren(call);
  const fn = kids[0];
  if (!fn) return undefined;
  const suffix = kids.find((c) => c.type === 'call_suffix');
  const va = suffix ? namedChildren(suffix).find((c) => c.type === 'value_arguments') : undefined;
  const args = va ? namedChildren(va).filter((c) => c.type === 'value_argument') : [];
  const lambdas = suffix ? namedChildren(suffix).filter((c) => c.type === 'lambda_literal' || c.type === 'annotated_lambda').map((c) => (c.type === 'annotated_lambda' ? namedChildren(c).find((k) => k.type === 'lambda_literal') ?? c : c)) : [];
  return { fn, args, lambdas };
}

const labelOf = (arg: SyntaxNode): string | undefined => {
  const l = field(arg, 'name');
  return l ? namedChildren(l)[0]?.text ?? l.text.replace(/:$/, '') : undefined;
};
const valueOf = (arg: SyntaxNode | undefined): SyntaxNode | undefined => (arg ? field(arg, 'value') ?? namedChildren(arg).pop() : undefined);
const argNamed = (args: SyntaxNode[], label: string): SyntaxNode | undefined => valueOf(args.find((a) => labelOf(a) === label));

/** Tên của `a.b` ở phần đuôi. */
function suffixName(nav: SyntaxNode): string | undefined {
  const s = field(nav, 'suffix');
  return s ? (field(s, 'suffix') ?? namedChildren(s)[0])?.text : undefined;
}

/** Method được gọi: `x.foo(...)` -> foo; `foo(...)` -> foo. */
function calleeName(fn: SyntaxNode): string | undefined {
  if (fn.type === 'simple_identifier') return fn.text;
  if (fn.type === 'navigation_expression') return suffixName(fn);
  return undefined;
}

/** `.GET`, `.post` (thành viên ngầm) -> GET/POST. */
function implicitMember(n: SyntaxNode | undefined): string | undefined {
  const u = unwrap(n);
  if (u?.type !== 'prefix_expression' || !u.text.startsWith('.')) return undefined;
  return u.text.slice(1);
}

/** Module SwiftPM của file: `Sources/App/x.swift` -> App; dự án Xcode: thư mục đầu tiên. */
export function swiftModuleOf(path: string): string {
  const parts = path.split('/');
  for (let i = parts.length - 2; i >= 0; i--) if ((parts[i] === 'Sources' || parts[i] === 'Tests') && i + 1 < parts.length - 1) return parts[i + 1] ?? '';
  return parts.length > 1 ? (parts[0] ?? '') : '';
}

class SwiftWalker {
  private readonly types = new Map<string, TypeInfo>();
  private readonly topFns = new Set<string>();
  private readonly fileConsts = new Map<string, string>();
  private web = false;
  private fn: FnState | undefined;
  /** Lời gọi `X.query(on:)` đã tính trong chuỗi bên ngoài: không tính lại. */
  private readonly handled = new Set<number>();

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {}

  run(): void {
    this.ctx.facts.package = swiftModuleOf(this.ctx.file);
    for (const n of namedChildren(this.root)) {
      if (n.type === 'import_declaration') {
        const mod = (namedChildren(n).find((c) => c.type === 'identifier')?.text ?? '').split('.')[0] ?? '';
        if (!mod) continue;
        if (/^(Vapor|Hummingbird|HummingbirdCore|XCTVapor|VaporTesting)$/.test(mod)) this.web = true;
        this.ctx.facts.imports.push({ local: '*', source: mod, imported: '*', line: startLineOf(n) });
      } else if (n.type === 'function_declaration') {
        const name = field(n, 'name')?.text;
        if (name) this.topFns.add(name);
      } else if (n.type === 'property_declaration') {
        const { name } = this.propertyNameType(n);
        const value = constString(field(n, 'value'));
        if (name && value !== undefined) this.fileConsts.set(name, value);
      }
    }
    this.collectTypes(this.root, '');
    this.container(this.root, this.ctx.fileNodeId, undefined);
  }

  // ---------- lượt 1: thành viên và field của mọi kiểu trong file (gộp cả extension) ----------

  private typeKey(node: SyntaxNode, outer: string): string | undefined {
    const nameNode = field(node, 'name');
    const name = nameNode?.type === 'user_type' ? typeName(nameNode) : nameNode?.text;
    if (!name) return undefined;
    return this.isExtension(node) ? name : outer ? `${outer}.${name}` : name;
  }

  private isExtension(node: SyntaxNode): boolean {
    return node.children.some((c) => c?.type === 'extension');
  }

  private info(qn: string): TypeInfo {
    let t = this.types.get(qn);
    if (!t) {
      t = { members: new Set(), fields: new Map(), consts: new Map() };
      this.types.set(qn, t);
    }
    return t;
  }

  private collectTypes(container: SyntaxNode, outer: string): void {
    for (const n of namedChildren(container)) {
      if (n.type !== 'class_declaration' && n.type !== 'protocol_declaration') continue;
      const qn = this.typeKey(n, outer);
      if (!qn) continue;
      const info = this.info(qn);
      const body = field(n, 'body');
      for (const m of body ? namedChildren(body) : []) {
        if (m.type === 'function_declaration' || m.type === 'protocol_function_declaration') {
          const name = field(m, 'name')?.text;
          if (name) info.members.add(name);
        } else if (m.type === 'property_declaration') {
          const { name, type } = this.propertyNameType(m);
          if (name && type) info.fields.set(name, type);
          const value = constString(field(m, 'value'));
          if (name && value !== undefined) info.consts.set(name, value);
        }
      }
      if (body) this.collectTypes(body, qn);
    }
  }

  private propertyNameType(n: SyntaxNode): { name: string | undefined; type: string | undefined } {
    const pattern = field(n, 'name');
    const name = pattern ? (field(pattern, 'bound_identifier') ?? namedChildren(pattern).find((c) => c.type === 'simple_identifier'))?.text : undefined;
    const ann = namedChildren(n).find((c) => c.type === 'type_annotation');
    const type = typeName(ann) ?? this.exprType(field(n, 'value'));
    return { name, type };
  }

  // ---------- lượt 2: khai báo ----------

  private container(container: SyntaxNode, parentId: string, owner: Owner | undefined): void {
    for (const n of namedChildren(container)) {
      switch (n.type) {
        case 'import_declaration':
        case 'comment':
        case 'multiline_comment':
          break;
        case 'class_declaration':
        case 'protocol_declaration':
          this.typeDecl(n, parentId, owner);
          break;
        case 'function_declaration':
        case 'protocol_function_declaration':
          this.functionDecl(n, parentId, owner);
          break;
        case 'init_declaration':
          if (owner) this.functionDecl(n, parentId, owner, 'init');
          break;
        case 'property_declaration':
          this.property(n, owner ? owner.id : parentId, owner);
          break;
        default:
          // deinit, subscript, câu lệnh cấp file (main.swift, script): lời gọi thuộc về class hoặc file.
          this.visit(n, owner ? owner.id : parentId, new Map(), owner);
      }
    }
  }

  private typeDecl(node: SyntaxNode, parentId: string, outer: Owner | undefined): void {
    const qn = this.typeKey(node, outer?.qn ?? '');
    if (!qn) return;
    const info = this.info(qn);
    const body = field(node, 'body');
    let id: string;
    if (this.isExtension(node)) {
      // extension X: method gắn vào class X nếu cùng file, không thì vào file (resolver tìm theo tên `X.m` trong module).
      id = this.ctx.nodes.find((n) => n.kind === 'class' && n.qualifiedName === qn)?.id ?? this.ctx.fileNodeId;
    } else {
      const name = qn.split('.').pop() ?? qn;
      const doc = docBefore(node);
      id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: qn, from: node, parentId, ...(doc ? { doc } : {}) });
    }
    const bases: string[] = [];
    for (const spec of namedChildren(node).filter((c) => c.type === 'inheritance_specifier')) {
      const base = typeName(field(spec, 'inherits_from') ?? namedChildren(spec)[0]);
      if (!base) continue;
      bases.push(base);
      if (id !== this.ctx.fileNodeId) this.ctx.addRef(id, { head: { type: 'name', name: base.split('.')[0] ?? base }, path: base.split('.').slice(1) }, 'extends', spec);
    }
    if (!this.isExtension(node)) this.tableOf(node, qn, id, bases, body);
    if (body) this.container(body, id, { qn, id, info });
  }

  /** Fluent `Model` + `static let schema`, GRDB record + `databaseTableName`, SwiftData `@Model`. */
  private tableOf(node: SyntaxNode, qn: string, classId: string, bases: string[], body: SyntaxNode | undefined): void {
    const statics = new Map<string, string>();
    for (const m of body ? namedChildren(body) : []) {
      if (m.type !== 'property_declaration' || !/\bstatic\b/.test(namedChildren(m).find((c) => c.type === 'modifiers')?.text ?? '')) continue;
      const { name } = this.propertyNameType(m);
      const value = constString(field(m, 'value')) ?? this.computedString(m);
      if (name && value !== undefined) statics.set(name, value);
    }
    const name = qn.split('.').pop() ?? qn;
    const attrs = namedChildren(node).find((c) => c.type === 'modifiers')?.text ?? '';
    const push = (table: string, store: string) => this.ctx.facts.tables.push({ name: table, startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId, store });
    const last = (b: string) => b.split('.').pop() ?? b;
    if (bases.some((b) => last(b) === 'Model') && statics.has('schema')) push(statics.get('schema') ?? name, 'fluent');
    else if (/@Model\b/.test(attrs)) push(name, 'swiftdata');
    else if (bases.some((b) => GRDB_BASES.test(last(b)))) push(statics.get('databaseTableName') ?? name.charAt(0).toLowerCase() + name.slice(1), 'grdb');
  }

  /** `static var schema: String { "todos" }` */
  private computedString(prop: SyntaxNode): string | undefined {
    const computed = namedChildren(prop).find((c) => c.type === 'computed_property');
    const stmts = computed ? namedChildren(computed).find((c) => c.type === 'statements') ?? computed : undefined;
    const only = stmts ? namedChildren(stmts) : [];
    const first = only[0]?.type === 'control_transfer_statement' ? field(only[0], 'result') : only[0];
    return only.length === 1 ? constString(first) : undefined;
  }

  private functionDecl(node: SyntaxNode, parentId: string, owner: Owner | undefined, kind?: 'init'): void {
    const name = kind === 'init' ? 'init' : field(node, 'name')?.text;
    if (!name) return;
    const qn = kind === 'init' ? `${owner?.qn}.constructor` : owner ? `${owner.qn}.${name}` : name;
    const doc = docBefore(node);
    const id = this.ctx.addSymbol({ kind: owner ? 'method' : 'function', name, qualifiedName: qn, from: node, parentId, ...(doc ? { doc } : {}) });
    const scope: Scope = new Map();
    const builders = new Map<string, string>();
    for (const p of namedChildren(node).filter((c) => c.type === 'parameter')) {
      const ext = field(p, 'external_name');
      const n = namedChildren(p).find((c) => c.type === 'simple_identifier' && c.startIndex !== ext?.startIndex)?.text;
      const t = typeName(namedChildren(p).find((c) => c.type === 'user_type' || c.type === 'optional_type'));
      if (!n) continue;
      scope.set(n, t);
      if (this.web && t && BUILDER_TYPES.test(t.split('.').pop() ?? t)) builders.set(n, '');
    }
    const saved = this.fn;
    this.fn = { id, qn, builders, urls: new Map(), consts: new Map() };
    this.visit(field(node, 'body'), id, scope, owner);
    this.fn = saved;
  }

  private property(node: SyntaxNode, fromId: string, owner: Owner | undefined): void {
    const attrs = namedChildren(node).find((c) => c.type === 'modifiers')?.text ?? '';
    // SwiftData: @Query var todos: [Todo]
    if (/@Query\b/.test(attrs)) {
      const t = elementType(namedChildren(node).find((c) => c.type === 'type_annotation'));
      if (t) this.ctx.addDb(fromId, 'reads', { type: 'model', ref: this.typeRef(t) }, node);
    }
    for (const c of namedChildren(node)) if (c.type !== 'modifiers' && c.type !== 'type_annotation' && c.type !== 'pattern') this.visit(c, fromId, new Map(), owner);
  }

  private typeRef(t: string): Ref {
    const [head = t, ...path] = t.split('.');
    return { head: { type: 'name', name: head }, path };
  }

  // ---------- biểu thức ----------

  /** Kiểu của giá trị: `Foo(...)`, `Foo.init(...)`, `X.find(...)`, `X.query(on:).first()`, `decode(X.self)`. */
  private exprType(expr: SyntaxNode | null | undefined): string | undefined {
    const e = unwrap(expr);
    if (e?.type !== 'call_expression') return undefined;
    const parts = callParts(e);
    if (!parts) return undefined;
    const { fn, args } = parts;
    if (fn.type === 'simple_identifier') return /^[A-Z]/.test(fn.text) ? fn.text : undefined;
    if (fn.type !== 'navigation_expression') return undefined;
    const method = suffixName(fn) ?? '';
    if (method === 'decode') {
      const v = unwrap(valueOf(args[0]));
      if (v?.type === 'navigation_expression' && suffixName(v) === 'self') return typeName(field(v, 'target')) ?? field(v, 'target')?.text;
    }
    const chain = this.callChain(e);
    const base = chain.base;
    if (base?.type === 'simple_identifier' && /^[A-Z]/.test(base.text)) {
      const ms = chain.methods;
      if (ms[0] === 'init') return base.text;
      if (ms.some((m) => m === 'find' || m === 'first' || m === 'fetchOne')) return base.text;
    }
    return undefined;
  }

  /** Chuỗi lời gọi `X.query(on: db).filter(...).all()`: gốc X và các method theo thứ tự từ trong ra ngoài. */
  private callChain(call: SyntaxNode): { base: SyntaxNode | undefined; methods: string[]; calls: SyntaxNode[]; args: SyntaxNode[][] } {
    const methods: string[] = [];
    const calls: SyntaxNode[] = [];
    const args: SyntaxNode[][] = [];
    let cur: SyntaxNode | undefined = call;
    for (let i = 0; i < 30 && cur; i++) {
      if (cur.type === 'call_expression') {
        const parts = callParts(cur);
        if (!parts || parts.fn.type !== 'navigation_expression') break;
        methods.unshift(suffixName(parts.fn) ?? '');
        calls.unshift(cur);
        args.unshift(parts.args);
        cur = unwrap(field(parts.fn, 'target'));
      } else if (cur.type === 'navigation_expression') {
        cur = unwrap(field(cur, 'target'));
      } else break;
    }
    return { base: cur, methods, calls, args };
  }

  /** Gốc + đường dẫn của `a.b.c` (không gồm lời gọi). */
  private chain(expr: SyntaxNode, scope: Scope, owner: Owner | undefined): { head: RefHead; path: string[] } | undefined {
    const path: string[] = [];
    let cur = unwrap(expr);
    while (cur?.type === 'navigation_expression') {
      const s = suffixName(cur);
      if (!s) return undefined;
      path.unshift(s);
      cur = unwrap(field(cur, 'target'));
    }
    if (!cur) return undefined;
    if (cur.type === 'self_expression') {
      if (!owner) return { head: { type: 'this' }, path };
      const ft = path[0] ? owner.info.fields.get(path[0]) : undefined;
      return ft ? { head: { type: 'typed', typeName: ft }, path: path.slice(1) } : { head: { type: 'typed', typeName: owner.qn }, path };
    }
    if (cur.type === 'super_expression') return { head: { type: 'super' }, path };
    if (cur.type === 'simple_identifier') {
      const n = cur.text;
      if (scope.has(n)) {
        const t = scope.get(n);
        return { head: t ? { type: 'typed', typeName: t } : { type: 'local', name: n }, path };
      }
      const ft = owner?.info.fields.get(n);
      if (ft) return { head: { type: 'typed', typeName: ft }, path };
      if (/^[A-Z]/.test(n)) return { head: { type: 'name', name: n }, path };
      if (owner?.info.members.has(n)) return { head: { type: 'typed', typeName: owner.qn }, path: [n, ...path] };
      return { head: { type: 'local', name: n }, path };
    }
    return { head: { type: 'unknown' }, path };
  }

  private visit(node: SyntaxNode | null | undefined, fromId: string, scope: Scope, owner: Owner | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'call_expression':
        this.call(node, fromId, scope, owner);
        return;
      case 'property_declaration': {
        const { name, type } = this.propertyNameType(node);
        const value = field(node, 'value');
        if (name) {
          scope.set(name, type);
          this.track(name, value, scope, owner);
        }
        for (const c of namedChildren(node)) if (c.type !== 'pattern' && c.type !== 'type_annotation' && c.type !== 'modifiers') this.visit(c, fromId, scope, owner);
        return;
      }
      case 'assignment': {
        // request.httpMethod = "POST"
        const target = namedChildren(field(node, 'target') ?? node)[0];
        const result = field(node, 'result');
        if (target?.type === 'navigation_expression' && suffixName(target) === 'httpMethod') {
          const v = unwrap(field(target, 'target'));
          const m = constString(result) ?? implicitMember(result);
          const info = v?.type === 'simple_identifier' ? this.fn?.urls.get(v.text) : undefined;
          if (info && m) info.method = m.toUpperCase();
        }
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, owner);
        return;
      }
      case 'guard_statement':
      case 'if_statement':
      case 'while_statement': {
        // guard let todo = try await Todo.find(...) else { }
        // Ghép tên với biểu thức điều kiện đứng ngay sau nó (dấu `=` cũng mang nhãn condition nên chỉ lấy node có tên).
        const conditions = node.childrenForFieldName('condition').filter((c): c is SyntaxNode => !!c && c.isNamed && c.type !== 'value_binding_pattern');
        for (const b of node.childrenForFieldName('bound_identifier')) {
          if (!b) continue;
          const cond = conditions.find((c) => c.startIndex > b.startIndex);
          scope.set(b.text, cond ? this.exprType(cond) : undefined);
        }
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, owner);
        return;
      }
      case 'lambda_literal': {
        const inner: Scope = new Map(scope);
        const type = namedChildren(node).find((c) => c.type === 'lambda_function_type');
        for (const p of type ? type.descendantsOfType('lambda_parameter') : []) {
          const n = p ? (field(p, 'name') ?? namedChildren(p).find((c) => c.type === 'simple_identifier'))?.text : undefined;
          if (n) inner.set(n, undefined);
        }
        for (const c of namedChildren(node)) if (c.type !== 'lambda_function_type') this.visit(c, fromId, inner, owner);
        return;
      }
      case 'line_string_literal':
      case 'multi_line_string_literal':
      case 'raw_string_literal': {
        const s = stringParts(node);
        if (s && !s.interp) this.sql(s.text, fromId, node);
        for (const c of namedChildren(node)) if (c.type === 'interpolated_expression') this.visit(c, fromId, scope, owner);
        return;
      }
      case 'function_declaration':
      case 'class_declaration':
        // Khai báo lồng trong hàm: lời gọi bên trong thuộc hàm chứa nó.
        for (const c of namedChildren(node)) if (c.type === 'function_body' || c.type === 'class_body') this.visit(c, fromId, new Map(scope), owner);
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, owner);
    }
  }

  /** Ghi nhớ biến giữ nhóm route hoặc URL: `let api = app.grouped("api")`, `let url = URL(string: "...")!`. */
  private track(name: string, value: SyntaxNode | undefined, scope: Scope, owner: Owner | undefined): void {
    if (!this.fn || !value) return;
    const s = constString(value);
    if (s !== undefined) this.fn.consts.set(name, s);
    const prefix = this.builderPrefix(value, scope, owner);
    if (prefix !== undefined) this.fn.builders.set(name, prefix);
    const url = this.urlOf(value);
    if (url) this.fn.urls.set(name, url);
  }

  /** Tiền tố route nếu biểu thức là một nhóm route của Vapor/Hummingbird. */
  private builderPrefix(expr: SyntaxNode | undefined, scope: Scope, owner: Owner | undefined): string | undefined {
    if (!this.web || !this.fn) return undefined;
    const e = unwrap(expr);
    if (!e) return undefined;
    if (e.type === 'simple_identifier') {
      const known = this.fn.builders.get(e.text);
      if (known !== undefined) return known;
      const t = scope.get(e.text) ?? owner?.info.fields.get(e.text);
      if (t && BUILDER_TYPES.test(t.split('.').pop() ?? t)) return '';
      return !scope.has(e.text) && BUILDER_NAMES.test(e.text) ? '' : undefined;
    }
    // app.routes
    if (e.type === 'navigation_expression' && suffixName(e) === 'routes') return this.builderPrefix(field(e, 'target'), scope, owner);
    if (e.type === 'call_expression') {
      const parts = callParts(e);
      if (parts?.fn.type !== 'navigation_expression') return undefined;
      const m = suffixName(parts.fn);
      if (m !== 'grouped' && m !== 'group') return undefined;
      const base = this.builderPrefix(field(parts.fn, 'target'), scope, owner);
      if (base === undefined) return undefined;
      return joinRoutePath(base, ...this.pathArgs(parts.args, scope, owner));
    }
    return undefined;
  }

  /** Các phần đường dẫn: chuỗi không nhãn (`"todos"`, `":id"`), `.anything`/`.catchall`. Đối số khác (middleware) bỏ qua. */
  /**
   * `dynamic`: lời gọi tạo route (`get`, `post`...), nơi mọi đối số không nhãn là phần đường dẫn: biến không rõ giá trị
   * và `X.parameter` (Vapor 3) thành `:p`. Ở `grouped`/`group` đối số không nhãn có thể là middleware: chỉ lấy chuỗi biết giá trị.
   */
  private pathArgs(args: SyntaxNode[], scope: Scope, owner: Owner | undefined, dynamic = false): string[] {
    const out: string[] = [];
    for (const a of args) {
      if (labelOf(a) !== undefined) continue;
      const v = unwrap(valueOf(a));
      const s = constString(v) ?? (v?.type === 'simple_identifier' && !scope.has(v.text) ? (this.fn?.consts.get(v.text) ?? owner?.info.consts.get(v.text) ?? this.fileConsts.get(v.text)) : undefined);
      if (s !== undefined) out.push(s);
      else if (implicitMember(v) === 'anything') out.push('*');
      else if (implicitMember(v) === 'catchall') out.push('**');
      else if (implicitMember(v) === 'parameter') out.push(':p');
      else if (dynamic && v && (v.type === 'simple_identifier' || (v.type === 'navigation_expression' && suffixName(v) === 'parameter'))) out.push(':p');
    }
    return out;
  }

  private call(call: SyntaxNode, fromId: string, scope: Scope, owner: Owner | undefined): void {
    const parts = callParts(call);
    if (!parts) return;
    const { fn, args, lambdas } = parts;
    if (this.route(fn, args, lambdas, fromId, scope, owner)) return;

    let ref: Ref | undefined;
    let role: 'call' | 'new' = 'call';
    let at: SyntaxNode = fn;
    const method = calleeName(fn) ?? '';
    // Thăm phần bên trong sau khi đã xét DB của cả chuỗi (`X.query(on:).filter().update()` chỉ tính một lần, là ghi).
    let inner: SyntaxNode | undefined;
    if (fn.type === 'simple_identifier') {
      if (scope.has(method)) ref = undefined;
      else if (/^[A-Z]/.test(method)) {
        ref = { head: { type: 'name', name: method }, path: [] };
        role = 'new';
      } else if (SWIFT_GLOBALS.has(method)) ref = { head: { type: 'global', name: method }, path: [] };
      else if (owner?.info.members.has(method) || (owner && !this.topFns.has(method))) ref = { head: { type: 'typed', typeName: owner.qn }, path: [method] };
      else ref = { head: { type: 'name', name: method }, path: [] };
    } else if (fn.type === 'navigation_expression') {
      const s = field(fn, 'suffix');
      if (s) at = s;
      const base = unwrap(field(fn, 'target'));
      if (base && (base.type === 'simple_identifier' || base.type === 'self_expression' || base.type === 'super_expression' || base.type === 'navigation_expression')) {
        ref = this.chain(fn, scope, owner);
        // Foo.init(...)
        if (ref?.head.type === 'name' && ref.path.length === 1 && ref.path[0] === 'init') {
          ref = { head: ref.head, path: [] };
          role = 'new';
        }
        if (base.type === 'navigation_expression') inner = this.innerCall(base);
      } else {
        const t = this.exprType(base);
        ref = t ? { head: { type: 'typed', typeName: t }, path: [method] } : { head: { type: 'unknown' }, path: [method] };
        inner = base;
      }
    } else inner = fn;

    if (ref && ref.head.type !== 'local' && ref.head.type !== 'unknown') this.ctx.addRef(fromId, ref, role, at);
    this.db(call, method, args, ref, fromId, scope);
    this.outbound(call, fn, method, args, ref, fromId);
    this.visit(inner, fromId, scope, owner);
    for (const a of args) this.visit(valueOf(a), fromId, scope, owner);
    for (const l of lambdas) this.visit(l, fromId, scope, owner);
  }

  /** Lời gọi nằm trong chuỗi thuộc tính: `a.b(x).c` -> `a.b(x)`. */
  private innerCall(nav: SyntaxNode): SyntaxNode | undefined {
    let cur: SyntaxNode | undefined = nav;
    while (cur?.type === 'navigation_expression') cur = unwrap(field(cur, 'target'));
    return cur && cur.type !== 'simple_identifier' && cur.type !== 'self_expression' && cur.type !== 'super_expression' ? cur : undefined;
  }

  /** Vapor/Hummingbird: `x.get("a", use: h)`, `x.on(.GET, "a")`, `x.group("a") { r in }`, `x.register(collection: C())`. */
  private route(fn: SyntaxNode, args: SyntaxNode[], lambdas: SyntaxNode[], fromId: string, scope: Scope, owner: Owner | undefined): boolean {
    if (!this.web || fn.type !== 'navigation_expression' || !this.fn) return false;
    const m = suffixName(fn) ?? '';
    if (!VERBS.has(m) && m !== 'on' && m !== 'group' && m !== 'register') return false;
    const prefix = this.builderPrefix(field(fn, 'target'), scope, owner);
    if (prefix === undefined) return false;
    const fnState = this.fn;

    if (m === 'group') {
      const inner = joinRoutePath(prefix, ...this.pathArgs(args, scope, owner));
      const lambda = lambdas[0];
      const type = lambda ? namedChildren(lambda).find((c) => c.type === 'lambda_function_type') : undefined;
      const param = type?.descendantsOfType('lambda_parameter')[0];
      const name = param ? (field(param, 'name') ?? namedChildren(param).find((c) => c.type === 'simple_identifier'))?.text : undefined;
      const saved = name !== undefined ? fnState.builders.get(name) : undefined;
      if (name) fnState.builders.set(name, inner);
      for (const a of args) this.visit(valueOf(a), fromId, scope, owner);
      if (lambda) {
        const innerScope: Scope = new Map(scope);
        for (const c of namedChildren(lambda)) if (c.type !== 'lambda_function_type') this.visit(c, fromId, innerScope, owner);
      }
      if (name) {
        if (saved === undefined) fnState.builders.delete(name);
        else fnState.builders.set(name, saved);
      }
      return true;
    }

    if (m === 'register') {
      // try routes.register(collection: TodoController()) -> route trong TodoController.boot nhận tiền tố.
      const v = unwrap(argNamed(args, 'collection'));
      const cls = v?.type === 'call_expression' ? this.exprType(v) : v?.type === 'simple_identifier' ? (scope.get(v.text) ?? owner?.info.fields.get(v.text)) : undefined;
      if (cls) this.ctx.facts.mounts.push({ prefix, samePackage: true, fn: `${cls}.boot`, within: fnState.qn, line: startLineOf(fn) });
      return false;
    }

    if (this.ctx.isTest) return false;
    let verb = m.toUpperCase();
    let pathArgs = args;
    if (m === 'on') {
      const first = implicitMember(valueOf(args[0]))?.toUpperCase();
      if (!first || !HTTP_METHODS.has(first)) return false;
      verb = first;
      pathArgs = args.slice(1);
    }
    const qualifiedName = `${verb} ${joinRoutePath(prefix, ...this.pathArgs(pathArgs, scope, owner, true))}`;
    const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: fn, parentId: fnState.id });
    const handler = argNamed(args, 'use');
    if (handler) {
      const h = unwrap(handler);
      let ref: Ref | undefined;
      if (h?.type === 'simple_identifier') {
        ref = owner && (owner.info.members.has(h.text) || !this.topFns.has(h.text)) ? { head: { type: 'typed', typeName: owner.qn }, path: [h.text] } : { head: { type: 'name', name: h.text }, path: [] };
      } else if (h) {
        const c = this.chain(h, scope, owner);
        if (c && c.head.type !== 'local' && c.head.type !== 'unknown') ref = c;
      }
      if (ref) this.ctx.addRef(routeId, ref, 'handler', handler);
    }
    for (const a of args) if (labelOf(a) !== 'use') this.visit(valueOf(a), routeId, scope, owner);
    for (const l of lambdas) this.visit(l, routeId, new Map(scope), owner);
    return true;
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  /** Fluent, GRDB, SwiftData. */
  private db(call: SyntaxNode, method: string, args: SyntaxNode[], ref: Ref | undefined, fromId: string, scope: Scope): void {
    if (this.handled.has(call.startIndex)) return;
    const chain = this.callChain(call);
    const base = chain.base;
    if (base?.type === 'simple_identifier' && /^[A-Z]/.test(base.text) && chain.methods.length > 0) {
      const model = { type: 'model' as const, ref: { head: { type: 'name' as const, name: base.text }, path: [] } };
      const queryAt = chain.methods.findIndex((m, i) => m === 'query' && (chain.args[i] ?? []).some((a) => labelOf(a) === 'on'));
      const fluentFind = chain.methods[0] === 'find' && (chain.args[0] ?? []).some((a) => labelOf(a) === 'on');
      const grdb = chain.methods.some((m) => GRDB_READS.has(m) || GRDB_WRITES.has(m));
      if (queryAt >= 0 || fluentFind || grdb) {
        const after = chain.methods.slice(queryAt + 1);
        const writes = after.some((m) => FLUENT_WRITES.has(m) || GRDB_WRITES.has(m));
        this.ctx.addDb(fromId, writes ? 'writes' : 'reads', model, call);
        for (const c of chain.calls) this.handled.add(c.startIndex);
        return;
      }
    }
    // todo.save(on: req.db), player.insert(db)
    if (INSTANCE_WRITES.has(method) && ref?.head.type === 'typed' && ref.path.length === 1) {
      const onDb = args.some((a) => labelOf(a) === 'on') || (args.length === 1 && labelOf(args[0] as SyntaxNode) === undefined && /db|database/i.test(valueOf(args[0])?.text ?? ''));
      if (onDb) this.ctx.addDb(fromId, 'writes', { type: 'model', ref: { head: ref.head, path: [] } }, call);
      return;
    }
    // SwiftData: modelContext.insert(todo) / delete(todo)
    if ((method === 'insert' || method === 'delete') && ref && /context$/i.test(ref.path[ref.path.length - 2] ?? (ref.head.type === 'local' ? ref.head.name : ''))) {
      const v = unwrap(valueOf(args[0]));
      const t = v?.type === 'simple_identifier' ? scope.get(v.text) : this.exprType(v);
      if (t) this.ctx.addDb(fromId, 'writes', { type: 'model', ref: this.typeRef(t) }, call);
    }
  }

  /** `URL(string: "...")`, `URLRequest(url: ...)` -> đường dẫn + method (mặc định GET). */
  private urlOf(expr: SyntaxNode | undefined): UrlInfo | undefined {
    const e = unwrap(expr);
    if (!e) return undefined;
    if (e.type === 'simple_identifier') {
      const known = this.fn?.urls.get(e.text);
      return known ? { ...known } : undefined;
    }
    const s = stringParts(e);
    if (s) {
      const t = templatePath(s.text, PLACEHOLDER);
      return t ? { ...t, method: 'GET' } : undefined;
    }
    if (e.type !== 'call_expression') return undefined;
    const parts = callParts(e);
    const name = parts?.fn.type === 'simple_identifier' ? parts.fn.text : undefined;
    if (!parts || !name) return undefined;
    if (name === 'URL' || name === 'URI') return this.urlOf(argNamed(parts.args, 'string') ?? valueOf(parts.args[0]));
    if (name === 'URLRequest') return this.urlOf(argNamed(parts.args, 'url'));
    return undefined;
  }

  private outbound(call: SyntaxNode, fn: SyntaxNode, method: string, args: SyntaxNode[], ref: Ref | undefined, fromId: string): void {
    if (fn.type !== 'navigation_expression') return;
    const push = (fact: Omit<OutboundFact, 'from' | 'line'>) => this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), ...fact });
    const recvText = field(fn, 'target')?.text ?? '';
    const recvLast = recvText.split('.').pop() ?? '';
    const recvType = ref?.head.type === 'typed' ? ref.head.typeName : '';

    // URLSession.shared.data(from: url), session.dataTask(with: request)
    if (SESSION_CALLS.has(method) && (/URLSession/.test(recvText) || /session$/i.test(recvLast) || recvType === 'URLSession')) {
      const u = this.urlOf(argNamed(args, 'from') ?? argNamed(args, 'for') ?? argNamed(args, 'with') ?? valueOf(args[0]));
      if (u) push({ http: { method: u.method, path: u.path, prefixUnknown: u.prefixUnknown } });
      return;
    }
    // AF.request("https://x/api/y", method: .post)
    if (method === 'request' && /^(AF|Alamofire|Session\.default)$/.test(recvText)) {
      const u = this.urlOf(valueOf(args[0]));
      const m = implicitMember(argNamed(args, 'method'))?.toUpperCase() ?? 'GET';
      if (u) push({ http: { method: m, path: u.path, prefixUnknown: u.prefixUnknown } });
      return;
    }
    // req.client.get("http://svc/x"), client.post(URI(string: ...))
    if (VERBS.has(method) && (recvLast === 'client' || /client$/i.test(recvLast) || recvType === 'Client')) {
      const u = this.urlOf(valueOf(args[0]));
      if (u) push({ http: { method: method.toUpperCase(), path: u.path, prefixUnknown: u.prefixUnknown } });
      return;
    }
    // XCTVapor: try app.test(.GET, "todos") { res in }
    if (method === 'test') {
      const verb = implicitMember(valueOf(args[0]))?.toUpperCase();
      const p = constString(valueOf(args[1]));
      if (verb && HTTP_METHODS.has(verb) && p !== undefined) push({ http: { method: verb, path: joinRoutePath(p), prefixUnknown: false } });
    }
  }
}

const blank = (text: string): string => text.replace(/[^\n]/g, ' ');
/** `#tên` mà grammar 0.7.1 hiểu; mọi macro khác (`#expect`, `#Preview`, `#filePath`) bỏ dấu `#` thành lời gọi/tên thường. */
const KNOWN_POUND = new Set(['if', 'elseif', 'else', 'endif', 'available', 'unavailable', 'selector', 'keyPath', 'file', 'line', 'column', 'function', 'dsohandle', 'colorLiteral', 'imageLiteral', 'fileLiteral', 'sourceLocation']);

/**
 * Vá văn bản trước khi parse, giữ nguyên độ dài và xuống dòng, cho những chỗ grammar tree-sitter-swift 0.7.1 không hiểu:
 * - `#if`/`#elseif`/`#else`/`#endif`, `#warning`, `#error` thành comment (chỉ thị giữa thân class làm hỏng cả file);
 * - macro tự do (`#expect(...)`, `#Preview { }`, `#filePath`): bỏ dấu `#`;
 * - cú pháp Swift 5.9–6.2: `unsafe x`, `nonisolated(unsafe)`, `throws(E)`, `consuming`/`sending`/`borrowing`, `consume x`,
 *   `@_lifetime(...)`, `switch try await x`, `if let x = try await f() {` (grammar hỏng khi `try` + `await` trong điều kiện);
 * - raw string một dòng `#"..."#` thành chuỗi thường (nháy bên trong đổi thành `'`), tuple rỗng làm đối số `f(())`.
 */
export function prepareSwiftSource(source: string): string {
  return source
    .replace(/^([ \t]*)#(if|elseif|else|endif|warning|error)\b/gm, (_m, ws: string, kw: string) => `${ws}//${kw.slice(1)}`)
    .replace(/(?<![\w"#])(#+)"([^\n]*?)"\1(?!["#])/g, (_m, h: string, body: string) => `${' '.repeat(h.length)}"${body.replace(/["\\]/g, "'")}"${' '.repeat(h.length)}`)
    .replace(/(?<![\w"#])#([A-Za-z_]\w*)/g, (m, name: string) => (KNOWN_POUND.has(name) ? m : ` ${name}`))
    .replace(/\bnonisolated\(unsafe\)/g, (m) => `nonisolated${blank(m.slice(11))}`)
    .replace(/\b(throws|rethrows)\(([^()\n]*)\)/g, (m, kw: string) => kw + blank(m.slice(kw.length)))
    .replace(/@_lifetime\([^()\n]*\)/g, blank)
    .replace(/(^|[{=(,:?]|\btry|\bawait|\breturn)([ \t]*)(unsafe|consume|copy)([ \t]+)(?=[\w$(.[])/gm, (_m, pre: string, ws: string, kw: string, ws2: string) => pre + ws + blank(kw) + ws2)
    .replace(/((?::|->)[ \t]*)((?:(?:consuming|sending|borrowing|__owned|__shared)[ \t]+)+)/g, (_m, pre: string, mods: string) => pre + blank(mods))
    .replace(/\bswitch([ \t]+)(try[?!]?[ \t]+)?(await[ \t]+)?/g, (m) => `switch${blank(m.slice(6))}`)
    .replace(/^([ \t]*(?:\}[ \t]*else[ \t]+)?(?:if|guard|while)\b[^\n]*?)\btry[?!]?(?=[ \t]+await\b)/gm, (m, pre: string) => pre + blank(m.slice(pre.length)))
    .replace(/\(\(\)(?=[,)])/g, '( 0');
}

export const swiftAdapter: LanguageAdapter = {
  id: 'swift',
  extensions: ['.swift'],
  grammarFor: () => 'tree-sitter-swift.wasm',
  prepareSource: prepareSwiftSource,
  extract(root, ctx) {
    new SwiftWalker(ctx, root).run();
  },
};
