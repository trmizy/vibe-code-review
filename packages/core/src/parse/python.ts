import { extractDjangoRoutes } from './django.js';
import { collectDynamoTables, MODEL_READS, MODEL_WRITES, pyDbAccessOfCall } from './pyDb.js';
import { CELERY_INVOKE, pikaConsumer, pyOutboundOfCall } from './pyOutbound.js';
import { namedChildren, startLineOf, stringLiteralValue, type ExtractContext, type LanguageAdapter } from './adapter.js';
import type { Ref, RefHead, RefRole, TableDefFact } from './facts.js';
import { sqlTablesInString } from './sql.js';
import { cleanPyDocstring } from './text.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Adapter cho Python.
 *
 * Node:
 * - def cấp module: function; def trong class: method; class lồng class: class.
 * - Hàm có decorator: vùng tính cả decorator.
 * - Route Flask/FastAPI (`@app.route`, `@bp.get`, `@router.post`, `@router.api_route`): mỗi HTTP method một node
 *   route (vùng là dòng decorator), nối tới hàm xử lý bằng cạnh `handles`.
 * - Hàm lồng trong hàm khác không tạo node riêng, TRỪ hàm xử lý route khai báo trong app factory
 *   (`def create_app(): @app.route(...) def x()`), vì đó là điểm vào của API.
 *
 * Facts: import, lời gọi kèm gốc, kế thừa, decorator, model SQLAlchemy/Django, truy cập ORM và SQL trong chuỗi.
 */

const ROUTE_DECORATOR_METHODS = new Set(['route', 'api_route', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const ROUTER_FACTORY = /^(?:[\w.]+\.)?(Flask|Blueprint|FastAPI|APIRouter|Sanic|Quart)$/;
const ROUTER_NAME = /^(app|api|bp|router|blueprint)$|_(bp|blueprint|router|api|app)$/;

const PY_GLOBALS = new Set([
  'print', 'len', 'str', 'int', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'frozenset', 'bytes', 'bytearray',
  'sum', 'min', 'max', 'abs', 'round', 'sorted', 'reversed', 'enumerate', 'zip', 'map', 'filter', 'range', 'any', 'all',
  'isinstance', 'issubclass', 'hasattr', 'getattr', 'setattr', 'delattr', 'type', 'object', 'super', 'open', 'iter',
  'next', 'repr', 'hash', 'id', 'callable', 'vars', 'dir', 'format', 'input', 'staticmethod', 'classmethod', 'property',
  'Exception', 'ValueError', 'TypeError', 'KeyError', 'IndexError', 'RuntimeError', 'NotImplementedError',
  'AttributeError', 'StopIteration', 'chr', 'ord', 'divmod', 'pow', 'globals', 'locals', 'exec', 'eval', 'compile',
]);

const DJANGO_READS = new Set(['all', 'filter', 'exclude', 'get', 'first', 'last', 'count', 'exists', 'values', 'values_list', 'aggregate', 'annotate', 'order_by', 'select_related', 'prefetch_related', 'raw', 'in_bulk', 'iterator', 'latest', 'earliest', 'distinct']);
const DJANGO_WRITES = new Set(['create', 'bulk_create', 'update', 'bulk_update', 'delete', 'get_or_create', 'update_or_create']);
const SA_SESSION_WRITES = new Set(['add', 'add_all', 'merge', 'delete']);

interface NodeScope {
  parentId: string;
  prefix: string;
  inClass: boolean;
}

/** Bảng biến của một phạm vi: tên -> tên kiểu (undefined nếu không rõ). */
class Scope {
  readonly vars = new Map<string, string | undefined>();

  constructor(
    readonly parent: Scope | undefined,
    readonly isFile: boolean,
    readonly classFields?: Map<string, string | undefined>,
  ) {}

  lookup(name: string): { scope: Scope; type: string | undefined } | undefined {
    if (this.vars.has(name)) return { scope: this, type: this.vars.get(name) };
    return this.parent?.lookup(name);
  }

  fields(): Map<string, string | undefined> | undefined {
    return this.classFields ?? this.parent?.fields();
  }
}

interface RouterInfo {
  prefix: string;
}

interface FileFacts {
  routers: Map<string, RouterInfo>;
  otherVars: Set<string>;
}

function join(prefix: string, name: string): string {
  return prefix ? `${prefix}.${name}` : name;
}

function keywordArg(args: SyntaxNode | null, key: string): SyntaxNode | undefined {
  if (!args) return undefined;
  for (const a of namedChildren(args)) {
    if (a.type === 'keyword_argument' && a.childForFieldName('name')?.text === key) {
      return a.childForFieldName('value') ?? undefined;
    }
  }
  return undefined;
}

function positionalArgs(args: SyntaxNode | null): SyntaxNode[] {
  return args ? namedChildren(args).filter((a) => a.type !== 'keyword_argument' && a.type !== 'comment') : [];
}

function collectRouterFacts(root: SyntaxNode): FileFacts {
  const routers = new Map<string, RouterInfo>();
  const otherVars = new Set<string>();
  for (const stmt of namedChildren(root)) {
    if (stmt.type !== 'expression_statement') continue;
    const asg = stmt.namedChild(0);
    if (!asg || asg.type !== 'assignment') continue;
    const left = asg.childForFieldName('left');
    const right = asg.childForFieldName('right');
    if (!left || left.type !== 'identifier' || !right) continue;
    if (right.type === 'call' && ROUTER_FACTORY.test(right.childForFieldName('function')?.text ?? '')) {
      const args = right.childForFieldName('arguments');
      const prefixNode = keywordArg(args, 'prefix') ?? keywordArg(args, 'url_prefix');
      routers.set(left.text, { prefix: stringLiteralValue(prefixNode) ?? '' });
    } else {
      otherVars.add(left.text);
    }
  }
  return { routers, otherVars };
}

/** Docstring: câu lệnh đầu tiên của thân hàm/class là một chuỗi. */
function docstringOf(def: SyntaxNode): string | undefined {
  const body = def.childForFieldName('body');
  const first = body ? namedChildren(body).find((c) => c.type !== 'comment') : undefined;
  if (!first || first.type !== 'expression_statement') return undefined;
  const str = first.namedChild(0);
  if (!str || str.type !== 'string') return undefined;
  return cleanPyDocstring(str.text);
}

/** Tên kiểu từ annotation hoặc từ `X(...)` có tên viết hoa. */
function typeFromAnnotation(t: SyntaxNode | null): string | undefined {
  if (!t) return undefined;
  const inner = t.type === 'type' ? t.namedChild(0) : t;
  if (!inner) return undefined;
  if (inner.type === 'identifier' || inner.type === 'attribute') return inner.text;
  if (inner.type === 'string') return stringLiteralValue(inner); // "Forward" reference
  return undefined;
}

function typeFromValue(value: SyntaxNode | null): string | undefined {
  if (value?.type !== 'call') return undefined;
  const fn = value.childForFieldName('function');
  if (!fn || (fn.type !== 'identifier' && fn.type !== 'attribute')) return undefined;
  const last = fn.text.split('.').pop() ?? '';
  return /^[A-Z]/.test(last) ? fn.text : undefined;
}

/** Tên được gán bởi một target (identifier, tuple, list). */
function targetNames(node: SyntaxNode | null, out: string[] = []): string[] {
  if (!node) return out;
  if (node.type === 'identifier') out.push(node.text);
  else if (['pattern_list', 'tuple_pattern', 'list_pattern', 'tuple', 'list', 'list_splat_pattern'].includes(node.type)) {
    for (const c of namedChildren(node)) targetNames(c, out);
  }
  return out;
}

function addParams(def: SyntaxNode, scope: Scope): void {
  const params = def.childForFieldName('parameters');
  if (!params) return;
  for (const p of namedChildren(params)) {
    if (p.type === 'identifier') scope.vars.set(p.text, undefined);
    else if (p.type === 'typed_parameter' || p.type === 'typed_default_parameter') {
      const name = p.type === 'typed_parameter' ? namedChildren(p).find((c) => c.type === 'identifier') : p.childForFieldName('name');
      if (name) scope.vars.set(name.text, typeFromAnnotation(p.childForFieldName('type')));
    } else if (p.type === 'default_parameter') {
      const name = p.childForFieldName('name');
      if (name) scope.vars.set(name.text, undefined);
    } else if (p.type === 'list_splat_pattern' || p.type === 'dictionary_splat_pattern') {
      const name = p.namedChild(0);
      if (name) scope.vars.set(name.text, undefined);
    }
  }
}

/** Biến cục bộ trong thân hàm (kể cả hàm lồng: gần đúng). */
function addLocals(body: SyntaxNode, scope: Scope): void {
  for (const n of body.descendantsOfType([
    'assignment', 'augmented_assignment', 'for_statement', 'for_in_clause', 'with_item', 'except_clause',
    'function_definition', 'class_definition', 'named_expression',
  ])) {
    if (!n) continue;
    switch (n.type) {
      case 'assignment': {
        const left = n.childForFieldName('left');
        if (left?.type === 'identifier') {
          scope.vars.set(left.text, typeFromAnnotation(n.childForFieldName('type')) ?? typeFromValue(n.childForFieldName('right')));
        } else {
          targetNames(left).forEach((x) => scope.vars.set(x, undefined));
        }
        break;
      }
      case 'augmented_assignment':
        targetNames(n.childForFieldName('left')).forEach((x) => scope.vars.has(x) || scope.vars.set(x, undefined));
        break;
      case 'for_statement':
      case 'for_in_clause':
        targetNames(n.childForFieldName('left')).forEach((x) => scope.vars.set(x, undefined));
        break;
      case 'with_item': {
        const value = n.childForFieldName('value');
        if (value?.type === 'as_pattern') {
          const target = namedChildren(value).find((c) => c.type === 'as_pattern_target');
          targetNames(target?.namedChild(0) ?? null).forEach((x) => scope.vars.set(x, undefined));
        }
        break;
      }
      case 'except_clause': {
        const asPattern = namedChildren(n).find((c) => c.type === 'as_pattern');
        const target = asPattern ? namedChildren(asPattern).find((c) => c.type === 'as_pattern_target') : undefined;
        targetNames(target?.namedChild(0) ?? null).forEach((x) => scope.vars.set(x, undefined));
        break;
      }
      case 'named_expression': {
        const name = n.childForFieldName('name');
        if (name) scope.vars.set(name.text, undefined);
        break;
      }
      default: {
        const name = n.childForFieldName('name');
        if (name) scope.vars.set(name.text, undefined);
      }
    }
  }
}

function snakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase();
}

class PyWalker {
  private readonly facts: FileFacts;
  private readonly fileScope = new Scope(undefined, true);
  /** Biến giữ bảng DynamoDB (`orders = dynamodb.Table('orders')`). */
  private readonly dynamoTables: Map<string, string>;

  constructor(
    private readonly ctx: ExtractContext,
    root: SyntaxNode,
  ) {
    this.facts = collectRouterFacts(root);
    this.dynamoTables = collectDynamoTables(root);
    for (const stmt of namedChildren(root)) {
      if (stmt.type !== 'expression_statement') continue;
      const asg = stmt.namedChild(0);
      const left = asg?.childForFieldName('left');
      if (asg?.type !== 'assignment' || left?.type !== 'identifier') continue;
      const type = typeFromAnnotation(asg.childForFieldName('type')) ?? typeFromValue(asg.childForFieldName('right'));
      if (type) this.fileScope.vars.set(left.text, type);
    }
    for (const imp of root.descendantsOfType(['import_statement', 'import_from_statement', 'future_import_statement'])) {
      if (imp) this.importStatement(imp);
    }
  }

  // ---------- import ----------

  private importStatement(stmt: SyntaxNode): void {
    const line = startLineOf(stmt);
    if (stmt.type === 'import_statement') {
      for (const c of namedChildren(stmt)) {
        if (c.type === 'dotted_name') {
          const source = c.text;
          const root = source.split('.')[0] ?? source;
          this.ctx.facts.imports.push({ local: root, source, imported: '*', line, ...(source.includes('.') ? { dottedRoot: true } : {}) });
        } else if (c.type === 'aliased_import') {
          const name = c.childForFieldName('name')?.text;
          const alias = c.childForFieldName('alias')?.text;
          if (name) this.ctx.facts.imports.push({ local: alias ?? name, source: name, imported: '*', line });
        }
      }
      return;
    }
    if (stmt.type !== 'import_from_statement') return;
    const moduleNode = stmt.childForFieldName('module_name');
    const source = moduleNode?.text ?? '';
    for (const c of namedChildren(stmt)) {
      if (c.id === moduleNode?.id) continue;
      if (c.type === 'wildcard_import') {
        this.ctx.facts.imports.push({ local: '*', source, imported: '*', line });
      } else if (c.type === 'dotted_name') {
        this.ctx.facts.imports.push({ local: c.text, source, imported: c.text, line });
      } else if (c.type === 'aliased_import') {
        const name = c.childForFieldName('name')?.text;
        const alias = c.childForFieldName('alias')?.text;
        if (name) this.ctx.facts.imports.push({ local: alias ?? name, source, imported: name, line });
      }
    }
  }

  // ---------- tham chiếu ----------

  private makeRef(expr: SyntaxNode | null, scope: Scope): { ref: Ref; at: SyntaxNode } | undefined {
    let cur = expr;
    if (!cur) return undefined;
    const path: string[] = [];
    let at: SyntaxNode = cur;
    let first = true;
    while (cur && cur.type === 'attribute') {
      const attr = cur.childForFieldName('attribute');
      if (!attr) return undefined;
      path.unshift(attr.text);
      if (first) {
        at = attr;
        first = false;
      }
      cur = cur.childForFieldName('object');
    }
    if (!cur) return undefined;
    let head: RefHead;
    if (cur.type === 'identifier') {
      const name = cur.text;
      if (name === 'self' || name === 'cls') {
        head = { type: 'this' };
        const fieldType = path.length >= 2 && path[0] !== undefined ? scope.fields()?.get(path[0]) : undefined;
        if (fieldType) {
          head = { type: 'typed', typeName: fieldType };
          path.shift();
        }
      } else {
        const found = scope.lookup(name);
        if (found && !found.scope.isFile) head = found.type ? { type: 'typed', typeName: found.type } : { type: 'local', name };
        else if (found?.type) head = { type: 'typed', typeName: found.type };
        else if (PY_GLOBALS.has(name)) head = { type: 'global', name };
        else head = { type: 'name', name };
      }
    } else if (cur.type === 'call' && cur.childForFieldName('function')?.text === 'super') {
      head = { type: 'super' };
    } else {
      head = { type: 'unknown' };
    }
    if (first) at = cur;
    return { ref: { head, path }, at };
  }

  private ref(from: string, expr: SyntaxNode | null, role: RefRole, scope: Scope): Ref | undefined {
    const r = this.makeRef(expr, scope);
    if (r) this.ctx.addRef(from, r.ref, role, r.at);
    return r?.ref;
  }

  // ---------- duyệt biểu thức ----------

  private visit(node: SyntaxNode | null, fromId: string, scope: Scope): void {
    if (!node) return;
    switch (node.type) {
      case 'call':
        this.visitCall(node, fromId, scope);
        return;
      case 'string': {
        const text = namedChildren(node)
          .filter((c) => c.type === 'string_content')
          .map((c) => c.text)
          .join(' $1 ');
        this.sql(text, fromId, node);
        for (const c of namedChildren(node)) if (c.type === 'interpolation') this.visit(c, fromId, scope);
        return;
      }
      case 'import_statement':
      case 'import_from_statement':
        return;
      case 'decorated_definition': {
        // Hàm route trong app factory có node riêng (xem nestedRouteHandlers).
        const decorators = namedChildren(node).filter((c) => c.type === 'decorator');
        if (!this.ctx.isTest && decorators.some((d) => this.routesOf(d).length > 0)) return;
        for (const c of namedChildren(node)) this.visit(c, fromId, scope);
        return;
      }
      case 'decorator': {
        const expr = node.namedChild(0);
        if (expr?.type === 'call') {
          this.ref(fromId, expr.childForFieldName('function'), 'decorator', scope);
          this.visit(expr.childForFieldName('arguments'), fromId, scope);
        } else {
          this.ref(fromId, expr, 'decorator', scope);
        }
        return;
      }
      case 'function_definition':
      case 'lambda': {
        const inner = new Scope(scope, false);
        addParams(node, inner);
        const body = node.childForFieldName('body');
        if (body && node.type === 'function_definition') addLocals(body, inner);
        this.visit(body, fromId, inner);
        return;
      }
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope);
    }
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  private visitCall(call: SyntaxNode, fromId: string, scope: Scope): void {
    const fn = call.childForFieldName('function');
    const args = call.childForFieldName('arguments');
    this.mount(fn, args, call);
    // pika consumer: channel.basic_consume(queue='jobs', on_message_callback=handle) -> điểm vào QUEUE jobs
    const consumer = this.ctx.isTest ? undefined : pikaConsumer(call);
    if (consumer && this.ctx.facts.imports.some((i) => i.source === 'pika' || i.source.startsWith('pika.') || i.source.startsWith('aio_pika'))) {
      const name = `QUEUE ${consumer[0]}`;
      const routeId = this.ctx.addSymbol({ kind: 'route', name, qualifiedName: name, from: call, parentId: fromId });
      if (consumer[1].type === 'identifier' || consumer[1].type === 'attribute') this.ref(routeId, consumer[1], 'handler', scope);
      return;
    }
    const r = this.makeRef(fn, scope);
    if (r) {
      this.ctx.addRef(fromId, r.ref, 'call', r.at);
      this.orm(r.ref, args, fromId, r.at, scope);
      // Celery: send_email.delay(...) là lời gọi tới chính task send_email.
      const last = r.ref.path[r.ref.path.length - 1];
      if (last && CELERY_INVOKE.has(last) && r.ref.head.type !== 'global') {
        this.ctx.addRef(fromId, { head: r.ref.head, path: r.ref.path.slice(0, -1) }, 'call', r.at);
      }
    }
    for (const hit of pyDbAccessOfCall(call, this.dynamoTables)) this.ctx.addDb(fromId, hit.access, hit.target, call);
    const out = pyOutboundOfCall(call);
    if (out) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), ...out });
    // Phần bên trong callee: a().b() -> a()
    let obj = fn;
    while (obj && obj.type === 'attribute') obj = obj.childForFieldName('object');
    if (obj && obj.type !== 'identifier' && !(obj.type === 'call' && obj.childForFieldName('function')?.text === 'super')) {
      this.visit(obj, fromId, scope);
    }
    if (!args) return;
    for (const arg of namedChildren(args)) {
      const value = arg.type === 'keyword_argument' ? arg.childForFieldName('value') : arg;
      if (value && (value.type === 'identifier' || value.type === 'attribute')) {
        this.ref(fromId, value, 'callback', scope);
      } else {
        this.visit(value, fromId, scope);
      }
    }
  }

  /**
   * Gắn router của module khác dưới tiền tố: FastAPI `app.include_router(orders.router, prefix='/orders')`,
   * Flask `app.register_blueprint(bp, url_prefix='/x')`, Starlette `app.mount('/x', sub_app)`.
   */
  private mount(fn: SyntaxNode | null, args: SyntaxNode | null, call: SyntaxNode): void {
    if (fn?.type !== 'attribute' || !args) return;
    const method = fn.childForFieldName('attribute')?.text;
    if (method !== 'include_router' && method !== 'register_blueprint' && method !== 'mount') return;
    const positional = positionalArgs(args);
    let prefix: string | undefined;
    let target: SyntaxNode | undefined;
    if (method === 'mount') {
      prefix = stringLiteralValue(positional[0]);
      target = positional[1] ?? keywordArg(args, 'app');
    } else {
      prefix = stringLiteralValue(keywordArg(args, method === 'include_router' ? 'prefix' : 'url_prefix') ?? null) ?? '';
      target = positional[0];
    }
    if (prefix === undefined || !target || (target.type !== 'identifier' && target.type !== 'attribute')) return;
    const local = target.text.split('.')[0]?.trim();
    if (local) this.ctx.facts.mounts.push({ prefix, local, line: startLineOf(call) });
  }

  /** Truy cập ORM: Django `X.objects.op()`, SQLAlchemy `session.query(X)`, `X.query.op()`, `session.add(X(...))`. */
  private orm(ref: Ref, args: SyntaxNode | null, fromId: string, at: SyntaxNode, scope: Scope): void {
    const { path } = ref;
    // select(User) là lời gọi trần: tên hàm nằm ở head.
    const op = path[path.length - 1] ?? (ref.head.type === 'name' ? ref.head.name : undefined);
    if (!op) return;
    // X.objects.op(...)
    if (path.length >= 2 && path[path.length - 2] === 'objects' && (DJANGO_READS.has(op) || DJANGO_WRITES.has(op))) {
      const model: Ref = { head: ref.head, path: path.slice(0, -2) };
      this.ctx.addDb(fromId, DJANGO_WRITES.has(op) ? 'writes' : 'reads', { type: 'model', ref: model }, at);
      return;
    }
    // X.query.op(...) (Flask-SQLAlchemy)
    if (path.length >= 2 && path[path.length - 2] === 'query') {
      const model: Ref = { head: ref.head, path: path.slice(0, -2) };
      this.ctx.addDb(fromId, op === 'delete' || op === 'update' ? 'writes' : 'reads', { type: 'model', ref: model }, at);
      return;
    }
    // Peewee / Tortoise: User.select(), User.filter(...), User.create(...). Chỉ nối khi User là model đã biết.
    if (path.length === 1 && ref.head.type === 'name' && /^[A-Z]/.test(ref.head.name) && (MODEL_READS.has(op) || MODEL_WRITES.has(op))) {
      this.ctx.addDb(fromId, MODEL_WRITES.has(op) ? 'writes' : 'reads', { type: 'model', ref: { head: ref.head, path: [] } }, at);
      return;
    }
    const first = positionalArgs(args)[0];
    // session.query(X, ...) / select(X)
    if ((op === 'query' || op === 'select') && first && (first.type === 'identifier' || first.type === 'attribute')) {
      const m = this.makeRef(first, scope);
      if (m) this.ctx.addDb(fromId, 'reads', { type: 'model', ref: m.ref }, at);
      return;
    }
    // session.add(X(...))
    if (SA_SESSION_WRITES.has(op) && path.length >= 1 && first?.type === 'call') {
      const m = this.makeRef(first.childForFieldName('function'), scope);
      if (m) this.ctx.addDb(fromId, 'writes', { type: 'model', ref: m.ref }, at);
    }
  }

  // ---------- câu lệnh và khai báo ----------

  block(parent: SyntaxNode, scope: NodeScope, vars: Scope = this.fileScope): void {
    for (const stmt of namedChildren(parent)) this.statement(stmt, scope, vars);
  }

  private statement(stmt: SyntaxNode, scope: NodeScope, vars: Scope): void {
    switch (stmt.type) {
      case 'function_definition':
        this.addFunction(stmt, stmt, [], scope, vars);
        return;
      case 'class_definition':
        this.addClass(stmt, stmt, [], scope, vars);
        return;
      case 'decorated_definition': {
        const def = stmt.childForFieldName('definition');
        if (!def) return;
        const decorators = namedChildren(stmt).filter((c) => c.type === 'decorator');
        if (def.type === 'function_definition') this.addFunction(stmt, def, decorators, scope, vars);
        else if (def.type === 'class_definition') this.addClass(stmt, def, decorators, scope, vars);
        return;
      }
      case 'expression_statement': {
        // f = lambda x: ...
        const asg = stmt.namedChild(0);
        const left = asg?.type === 'assignment' ? asg.childForFieldName('left') : null;
        const right = asg?.type === 'assignment' ? asg.childForFieldName('right') : null;
        if (left?.type === 'identifier' && right?.type === 'lambda') {
          const id = this.ctx.addSymbol({
            kind: scope.inClass ? 'method' : 'function',
            name: left.text,
            qualifiedName: join(scope.prefix, left.text),
            from: stmt,
            parentId: scope.parentId,
          });
          this.visit(right, id, vars);
          return;
        }
        this.visit(stmt, scope.parentId, vars);
        return;
      }
      case 'if_statement':
      case 'try_statement':
      case 'with_statement': {
        // if __name__ == "__main__": / try: import ... — vẫn tìm def bên trong.
        if (scope.inClass || scope.parentId !== this.ctx.fileNodeId) {
          this.visit(stmt, scope.parentId, vars);
          return;
        }
        for (const child of namedChildren(stmt)) {
          if (child.type === 'block') this.block(child, scope, vars);
          else if (['else_clause', 'elif_clause', 'except_clause', 'finally_clause'].includes(child.type)) {
            for (const b of namedChildren(child)) {
              if (b.type === 'block') this.block(b, scope, vars);
              else this.visit(b, scope.parentId, vars);
            }
          } else {
            this.visit(child, scope.parentId, vars);
          }
        }
        return;
      }
      case 'import_statement':
      case 'import_from_statement':
      case 'future_import_statement':
      case 'comment':
        return;
      default:
        this.visit(stmt, scope.parentId, vars);
    }
  }

  private addClass(outer: SyntaxNode, def: SyntaxNode, decorators: SyntaxNode[], scope: NodeScope, vars: Scope): void {
    const name = def.childForFieldName('name')?.text;
    if (!name) return;
    const qualifiedName = join(scope.prefix, name);
    const id = this.ctx.addSymbol({
      kind: 'class',
      name,
      qualifiedName,
      from: outer,
      parentId: scope.parentId,
      doc: docstringOf(def),
    });
    for (const d of decorators) this.visit(d, id, vars);
    const supers = def.childForFieldName('superclasses');
    const bases: string[] = [];
    for (const b of supers ? namedChildren(supers) : []) {
      if (b.type === 'keyword_argument') {
        // SQLModel: class User(SQLModel, table=True)
        if (b.childForFieldName('name')?.text === 'table' && b.childForFieldName('value')?.text === 'True') bases.push('table=True');
        continue;
      }
      bases.push(b.text);
      this.ref(id, b, 'extends', vars);
    }
    const body = def.childForFieldName('body');
    if (!body) return;
    this.tableOf(def, name, id, bases, body);
    const classVars = new Scope(vars, false, this.classFieldTypes(body));
    this.block(body, { parentId: id, prefix: qualifiedName, inClass: true }, classVars);
  }

  /** Model SQLAlchemy (__tablename__, db.Model) và Django (models.Model). */
  private tableOf(def: SyntaxNode, name: string, classId: string, bases: string[], body: SyntaxNode): void {
    let tablename: string | undefined;
    let metaTable: string | undefined;
    let abstract = false;
    for (const stmt of namedChildren(body)) {
      if (stmt.type === 'expression_statement') {
        const asg = stmt.namedChild(0);
        if (asg?.type === 'assignment' && asg.childForFieldName('left')?.text === '__tablename__') {
          tablename = stringLiteralValue(asg.childForFieldName('right'));
        }
        if (asg?.type === 'assignment' && asg.childForFieldName('left')?.text === '__abstract__' && asg.childForFieldName('right')?.text === 'True') {
          abstract = true;
        }
      } else if (stmt.type === 'class_definition' && stmt.childForFieldName('name')?.text === 'Meta') {
        const metaBody = stmt.childForFieldName('body');
        for (const m of metaBody ? namedChildren(metaBody) : []) {
          const asg = m.namedChild(0);
          if (asg?.type !== 'assignment') continue;
          const key = asg.childForFieldName('left')?.text;
          if (key === 'db_table' || key === 'table_name' || key === 'table') metaTable = stringLiteralValue(asg.childForFieldName('right'));
          if (key === 'abstract' && asg.childForFieldName('right')?.text === 'True') abstract = true;
        }
      }
    }
    if (abstract) return;
    let table: string | undefined;
    if (tablename) table = tablename;
    else if (bases.includes('table=True')) table = name.toLowerCase(); // SQLModel mặc định: tên class viết thường
    else if (bases.some((b) => /(^|\.)db\.Model$/.test(b))) table = snakeCase(name); // Flask-SQLAlchemy
    else if (bases.some((b) => /(^|\.)Model$/.test(b)) && this.ctx.facts.imports.some((i) => /^(peewee|playhouse|tortoise)(\.|$)/.test(i.source))) {
      // Peewee (Meta.table_name) / Tortoise (Meta.table); mặc định tên class viết thường.
      table = metaTable ?? name.toLowerCase();
    }
    else if (bases.some((b) => b === 'models.Model' || b === 'Model' || /\bdjango\.db\.models\.Model$/.test(b))) {
      // Django: <app_label>_<model>; app_label là thư mục chứa models.py hoặc gói models/.
      const parts = this.ctx.file.split('/');
      const fileName = parts[parts.length - 1] ?? '';
      const appDir = fileName === 'models.py' ? parts[parts.length - 2] : parts[parts.length - 3];
      table = metaTable ?? (appDir ? `${appDir}_${name.toLowerCase()}` : name.toLowerCase());
    }
    if (!table) return;
    const fact: TableDefFact = {
      name: table,
      startLine: startLineOf(def.parent?.type === 'decorated_definition' ? def.parent : def),
      endLine: def.endPosition.row + 1,
      classId,
      source: 'orm',
    };
    this.ctx.facts.tables.push(fact);
  }

  /** Kiểu của `self.x`: gán `self.x = T(...)`, hoặc `self.x = param` với param có annotation. */
  private classFieldTypes(body: SyntaxNode): Map<string, string | undefined> {
    const fields = new Map<string, string | undefined>();
    for (const def of namedChildren(body)) {
      const fn = def.type === 'decorated_definition' ? def.childForFieldName('definition') : def;
      if (fn?.type !== 'function_definition') continue;
      const params = new Scope(undefined, false);
      addParams(fn, params);
      for (const asg of fn.descendantsOfType('assignment')) {
        const left = asg?.childForFieldName('left');
        if (!asg || left?.type !== 'attribute' || left.childForFieldName('object')?.text !== 'self') continue;
        const name = left.childForFieldName('attribute')?.text;
        if (!name) continue;
        const right = asg.childForFieldName('right');
        const type =
          typeFromAnnotation(asg.childForFieldName('type')) ??
          typeFromValue(right) ??
          (right?.type === 'identifier' ? params.vars.get(right.text) : undefined);
        if (type && !fields.get(name)) fields.set(name, type);
        else if (!fields.has(name)) fields.set(name, undefined);
      }
    }
    return fields;
  }

  private addFunction(outer: SyntaxNode, def: SyntaxNode, decorators: SyntaxNode[], scope: NodeScope, vars: Scope): string | undefined {
    const name = def.childForFieldName('name')?.text;
    if (!name) return undefined;
    const routes = this.ctx.isTest ? [] : decorators.flatMap((d) => this.routesOf(d));
    const routeIds = routes.map(({ verb, path, decorator }) =>
      this.ctx.addSymbol({
        kind: 'route',
        name: `${verb} ${path}`,
        qualifiedName: `${verb} ${path}`,
        from: decorator,
        parentId: scope.parentId,
      }),
    );
    const id = this.ctx.addSymbol({
      kind: scope.inClass ? 'method' : 'function',
      name,
      qualifiedName: join(scope.prefix, name),
      from: outer,
      parentId: scope.parentId,
      doc: docstringOf(def),
    });
    routeIds.forEach((routeId, i) => {
      const decorator = routes[i]?.decorator;
      if (decorator) this.ctx.addEdge(routeId, id, 'handles', decorator);
    });
    const routeDecorators = new Set(routes.map((r) => r.decorator.id));
    for (const d of decorators) if (!routeDecorators.has(d.id)) this.visit(d, id, vars);

    const local = new Scope(vars, false);
    addParams(def, local);
    const body = def.childForFieldName('body');
    if (body) {
      addLocals(body, local);
      this.visit(body, id, local);
      this.nestedRouteHandlers(body, id, local);
    }
    return id;
  }

  /** Hàm xử lý route khai báo bên trong hàm khác (app factory). Các hàm lồng khác bị bỏ qua. */
  private nestedRouteHandlers(body: SyntaxNode, parentId: string, vars: Scope): void {
    if (this.ctx.isTest) return;
    for (const dec of body.descendantsOfType('decorated_definition')) {
      if (!dec) continue;
      const def = dec.childForFieldName('definition');
      if (def?.type !== 'function_definition') continue;
      const decorators = namedChildren(dec).filter((c) => c.type === 'decorator');
      if (!decorators.some((d) => this.routesOf(d).length > 0)) continue;
      // Chỉ lấy hàm nằm trực tiếp trong hàm cha; hàm lồng sâu hơn do lần gọi đệ quy xử lý.
      let between = dec.parent;
      let nested = false;
      while (between && between.id !== body.id) {
        if (between.type === 'function_definition' || between.type === 'class_definition') nested = true;
        between = between.parent;
      }
      if (nested) continue;
      this.addFunction(dec, def, decorators, { parentId, prefix: '', inClass: false }, vars);
    }
  }

  private routesOf(decorator: SyntaxNode): { verb: string; path: string; decorator: SyntaxNode }[] {
    const call = decorator.namedChild(0);
    if (!call || call.type !== 'call') return [];
    const fn = call.childForFieldName('function');
    if (!fn || fn.type !== 'attribute') return [];
    const receiver = fn.childForFieldName('object');
    const method = fn.childForFieldName('attribute')?.text;
    if (!receiver || receiver.type !== 'identifier' || !method || !ROUTE_DECORATOR_METHODS.has(method)) return [];
    const info = this.facts.routers.get(receiver.text);
    if (!info && (this.facts.otherVars.has(receiver.text) || !ROUTER_NAME.test(receiver.text))) return [];
    const args = call.childForFieldName('arguments');
    const firstPositional = positionalArgs(args)[0];
    const path = stringLiteralValue(firstPositional ?? keywordArg(args, 'path') ?? keywordArg(args, 'rule'));
    if (path === undefined || !path.startsWith('/')) return [];
    const fullPath = (info?.prefix ?? '') + path;
    let verbs: string[];
    if (method === 'route' || method === 'api_route') {
      const methodsNode = keywordArg(args, 'methods');
      verbs = methodsNode
        ? namedChildren(methodsNode).map((m) => stringLiteralValue(m)?.toUpperCase()).filter((m): m is string => !!m)
        : ['GET'];
      if (verbs.length === 0) verbs = ['GET'];
    } else {
      verbs = [method.toUpperCase()];
    }
    return verbs.map((verb) => ({ verb, path: fullPath, decorator }));
  }
}

export const pythonAdapter: LanguageAdapter = {
  id: 'python',
  extensions: ['.py', '.pyi'],
  grammarFor: () => 'tree-sitter-python.wasm',
  extract(root, ctx) {
    new PyWalker(ctx, root).block(root, { parentId: ctx.fileNodeId, prefix: '', inClass: false });
    extractDjangoRoutes(root, ctx);
  },
};
