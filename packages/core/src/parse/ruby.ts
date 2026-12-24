import { namedChildren, startLineOf, endLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { docBefore, literalString, templatePath } from './common.js';
import type { Ref, RefHead, RefRole } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import { pluralize, snakeCase } from './tsDb.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Ruby: module/class lồng nhau, method (`def`, `def self.x`), hàm cấp file; một phạm vi chung cho cả repo (autoload).
 * Route: Rails `config/routes.rb` (`resources`/`resource` lồng nhau, `member`/`collection`, `namespace`, `scope`,
 * `get 'x', to: 'c#a'`, `root`), Sinatra (`get '/x' do`).
 * DB: ActiveRecord (model, `self.table_name`, `Order.where(...)`, `@order.save`), SQL trong chuỗi.
 * Ra ngoài: HTTParty, RestClient, Faraday; request spec (`get '/api/orders'`). Job: `X.perform_later` -> `X#perform`.
 */

const AR_READS = new Set([
  'all', 'find', 'find_by', 'find_by!', 'where', 'first', 'last', 'take', 'pluck', 'count', 'exists?', 'order', 'includes', 'joins',
  'select', 'limit', 'find_each', 'find_in_batches', 'sum', 'maximum', 'minimum', 'average', 'ids', 'find_or_initialize_by', 'preload',
  'eager_load', 'group', 'having', 'distinct', 'offset', 'page', 'find_sole_by', 'sole', 'find_by_sql',
]);
const AR_WRITES = new Set([
  'create', 'create!', 'update', 'update!', 'update_all', 'destroy', 'destroy_all', 'delete', 'delete_all', 'save', 'save!', 'insert',
  'insert_all', 'upsert', 'upsert_all', 'increment!', 'decrement!', 'touch', 'find_or_create_by', 'find_or_create_by!', 'update_column',
  'update_columns', 'toggle!',
]);
const MODEL_BASES = /^(ApplicationRecord|ActiveRecord::Base)$/;
const RAILS_VERBS: Record<string, string> = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE', options: 'OPTIONS', match: 'ANY' };
const CALLBACKS = /^(before|after|around|skip_before|skip_after|skip_around|prepend_before|append_before)_(action|filter|save|create|update|destroy|validation|commit)$/;
const HTTP_CLIENT_CONSTS = new Set(['HTTParty', 'RestClient', 'Faraday', 'HTTP']);
const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head']);

const RESOURCE_ACTIONS: [string, string, string][] = [
  ['GET', '', 'index'],
  ['GET', '/new', 'new'],
  ['POST', '', 'create'],
  ['GET', '/:id', 'show'],
  ['GET', '/:id/edit', 'edit'],
  ['PATCH', '/:id', 'update'],
  ['PUT', '/:id', 'update'],
  ['DELETE', '/:id', 'destroy'],
];

interface ClassCtx {
  id: string;
  qn: string;
  name: string;
  fields: Map<string, string>;
}

type Scope = Map<string, string | undefined>;

/** Ngữ cảnh khi duyệt khối routes.draw. */
interface RouteCtx {
  path: string;
  /** Module controller (`namespace :api` -> ['Api']). */
  modules: string[];
  /** Trong `resources :orders do ... end`: controller và đường dẫn của từng phần tử. */
  resource?: { controller: string; member: string; collection: string };
  /** Trong `member do` / `collection do`. */
  on?: 'member' | 'collection';
}

function camelize(s: string): string {
  return s
    .split('/')
    .map((part) => part.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(''))
    .join('::');
}

function singular(s: string): string {
  if (s.endsWith('ies')) return `${s.slice(0, -3)}y`;
  if (/(ss|x|ch|sh)es$/.test(s)) return s.slice(0, -2);
  if (s.endsWith('s') && !s.endsWith('ss')) return s.slice(0, -1);
  return s;
}

function symbolOrString(node: SyntaxNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'simple_symbol') return node.text.slice(1);
  if (node.type === 'hash_key_symbol') return node.text;
  return literalString(node);
}

function constName(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'constant') return node.text;
  if (node.type === 'scope_resolution') return node.text.replace(/^::/, '').replace(/::/g, '.');
  return undefined;
}

function args(call: SyntaxNode): SyntaxNode[] {
  const list = call.childForFieldName('arguments');
  return list ? namedChildren(list).filter((c) => c.type !== 'comment') : [];
}

function pairValue(list: SyntaxNode[], key: string): SyntaxNode | undefined {
  for (const a of list) {
    if (a.type !== 'pair') continue;
    if (symbolOrString(a.childForFieldName('key') ?? undefined) === key) return a.childForFieldName('value') ?? undefined;
  }
  return undefined;
}

function symbols(node: SyntaxNode | undefined): string[] {
  if (!node) return [];
  if (node.type === 'array') return namedChildren(node).map((c) => symbolOrString(c)).filter((s): s is string => s !== undefined);
  const one = symbolOrString(node);
  return one === undefined ? [] : [one];
}

class RubyWalker {
  private readonly isRoutesFile: boolean;

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {
    this.isRoutesFile = /(^|\/)config\/routes(\.rb|\/[^/]+\.rb)$/.test(ctx.file);
  }

  run(): void {
    this.ctx.facts.package = '';
    this.body(this.root, undefined, this.ctx.fileNodeId, '');
  }

  private doc(node: SyntaxNode): string | undefined {
    const own = docBefore(node, { hash: true });
    if (own) return own;
    // Comment đầu thân module nằm ngoài body_statement.
    const parent = node.parent;
    if (parent?.type === 'body_statement' && parent.namedChildren[0]?.id === node.id) return docBefore(parent, { hash: true });
    return undefined;
  }

  private body(container: SyntaxNode, cls: ClassCtx | undefined, parentId: string, prefix: string): void {
    const scope: Scope = new Map();
    for (const c of namedChildren(container)) {
      switch (c.type) {
        case 'module':
        case 'class':
          this.classDecl(c, parentId, prefix);
          break;
        case 'singleton_class':
          if (c.childForFieldName('body')) this.body(c.childForFieldName('body') as SyntaxNode, cls, parentId, prefix);
          break;
        case 'method':
        case 'singleton_method':
          this.method(c, cls, parentId, prefix);
          break;
        case 'body_statement':
          this.body(c, cls, parentId, prefix);
          break;
        case 'comment':
          break;
        default:
          this.visit(c, cls?.id ?? this.ctx.fileNodeId, scope, cls);
      }
    }
  }

  private classDecl(node: SyntaxNode, parentId: string, prefix: string): void {
    const raw = constName(node.childForFieldName('name'));
    if (!raw) return;
    const qn = prefix ? `${prefix}.${raw}` : raw;
    const name = raw.split('.').pop() ?? raw;
    const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: qn, from: node, parentId, doc: this.doc(node) });
    const cls: ClassCtx = { id, qn, name, fields: new Map() };
    const superNode = node.childForFieldName('superclass')?.namedChildren[0];
    const superName = constName(superNode);
    if (superName && superNode) {
      const [head, ...path] = superName.split('.');
      if (head) this.ctx.addRef(id, { head: { type: 'name', name: head }, path }, 'extends', superNode);
    }
    const body = node.childForFieldName('body');
    if (superName && MODEL_BASES.test(superName.replace(/\./g, '::'))) {
      let table: string | undefined;
      for (const a of body?.descendantsOfType('assignment') ?? []) {
        const left = a?.childForFieldName('left');
        if (left?.type === 'call' && left.childForFieldName('receiver')?.type === 'self' && left.childForFieldName('method')?.text === 'table_name') {
          table = literalString(a?.childForFieldName('right'));
        }
      }
      this.ctx.facts.tables.push({ name: table ?? pluralize(snakeCase(name)), startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId: id, store: 'activerecord' });
    }
    // include/extend Module: method của module coi như kế thừa.
    for (const c of body ? namedChildren(body) : []) {
      if (c.type !== 'call' || c.childForFieldName('receiver')) continue;
      const m = c.childForFieldName('method')?.text;
      if (m === 'include' || m === 'extend' || m === 'prepend') {
        for (const a of args(c)) {
          const n = constName(a);
          const [head, ...path] = (n ?? '').split('.');
          if (head) this.ctx.addRef(id, { head: { type: 'name', name: head }, path }, 'extends', a);
        }
      }
    }
    if (body) this.body(body, cls, id, qn);
  }

  private method(node: SyntaxNode, cls: ClassCtx | undefined, parentId: string, prefix: string): void {
    const raw = node.childForFieldName('name')?.text;
    if (!raw) return;
    const name = raw === 'initialize' && cls ? 'constructor' : raw;
    const qn = cls ? `${cls.qn}.${name}` : prefix ? `${prefix}.${name}` : name;
    const id = this.ctx.addSymbol({ kind: cls ? 'method' : 'function', name: raw, qualifiedName: qn, from: node, parentId, doc: this.doc(node) });
    const scope: Scope = new Map();
    const params = node.childForFieldName('parameters');
    for (const p of params ? namedChildren(params) : []) {
      const n = p.type === 'identifier' ? p.text : p.childForFieldName('name')?.text;
      if (n) scope.set(n, undefined);
    }
    this.visit(node.childForFieldName('body'), id, scope, cls);
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  /** Kiểu của giá trị: `Foo.new`, `Foo::Bar.new(...)`. */
  private valueType(node: SyntaxNode | null | undefined): string | undefined {
    if (node?.type !== 'call' || node.childForFieldName('method')?.text !== 'new') return undefined;
    return constName(node.childForFieldName('receiver'));
  }

  private receiverHead(recv: SyntaxNode, scope: Scope, cls: ClassCtx | undefined): { head: RefHead; path: string[] } | undefined {
    if (recv.type === 'self') return { head: { type: 'this' }, path: [] };
    const c = constName(recv);
    if (c) {
      const [head, ...path] = c.split('.');
      return head ? { head: { type: 'name', name: head }, path } : undefined;
    }
    if (recv.type === 'identifier') {
      const t = scope.get(recv.text);
      return t ? { head: { type: 'typed', typeName: t }, path: [] } : { head: { type: 'local', name: recv.text }, path: [] };
    }
    if (recv.type === 'instance_variable') {
      const t = cls?.fields.get(recv.text);
      return t ? { head: { type: 'typed', typeName: t }, path: [] } : { head: { type: 'local', name: recv.text }, path: [] };
    }
    const t = this.valueType(recv);
    if (t) return { head: { type: 'typed', typeName: t }, path: [] };
    return undefined;
  }

  private visit(node: SyntaxNode | null, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'call':
        this.call(node, fromId, scope, cls);
        return;
      case 'assignment': {
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        const t = this.valueType(right);
        if (left?.type === 'identifier') scope.set(left.text, t);
        else if (left?.type === 'instance_variable' && t && cls) cls.fields.set(left.text, t);
        this.visit(right, fromId, scope, cls);
        return;
      }
      case 'string':
      case 'heredoc_body':
        this.sql(literalString(node) ?? node.text, fromId, node);
        return;
      case 'method':
      case 'singleton_method':
      case 'class':
      case 'module':
        // Định nghĩa lồng trong khối (hiếm): bỏ qua thân.
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, cls);
    }
  }

  private call(call: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const recv = call.childForFieldName('receiver');
    const methodNode = call.childForFieldName('method');
    const method = methodNode?.text ?? '';
    const list = args(call);
    const block = call.childForFieldName('block');

    // Rails routes.draw
    if (method === 'draw' && block && /routes$/.test(recv?.text ?? '')) {
      this.routes(block, { path: '', modules: [] }, fromId);
      return;
    }
    // Sinatra: get '/x' do ... end
    if (!this.ctx.isTest && !recv && !this.isRoutesFile && RAILS_VERBS[method] && method !== 'match' && block && literalString(list[0])?.startsWith('/')) {
      const qualifiedName = `${RAILS_VERBS[method] ?? 'ANY'} ${joinRoutePath(literalString(list[0]) ?? '')}`;
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: call, parentId: fromId });
      this.visit(block, routeId, new Map(scope), cls);
      return;
    }
    // Request spec / test: get '/api/orders'
    if (this.ctx.isTest && !recv && HTTP_VERBS.has(method)) {
      const url = this.urlOf(list[0]);
      if (url) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: { method: method.toUpperCase(), ...url } });
    }
    // before_action :auth
    if (!recv && CALLBACKS.test(method) && cls) {
      for (const a of list) {
        const s = a.type === 'simple_symbol' ? a.text.slice(1) : undefined;
        if (s) this.ctx.addRef(cls.id, { head: { type: 'this' }, path: [s] }, 'decorator', a);
      }
    }

    let ref: Ref | undefined;
    let role: RefRole = 'call';
    if (!recv) {
      if (method && !/^(require|require_relative|include|extend|prepend|attr_\w+|private|protected|public|puts|p|raise|lambda|proc|loop|has_many|belongs_to|has_one|validates?\w*|scope|delegate)$/.test(method)) {
        ref = cls ? { head: { type: 'this' }, path: [method] } : { head: { type: 'name', name: method }, path: [] };
      }
      if (method === 'require_relative' || method === 'require') {
        const src = literalString(list[0]);
        if (src) this.ctx.facts.imports.push({ local: '', source: method === 'require_relative' && !src.startsWith('.') ? `./${src}` : src, imported: '*', line: startLineOf(call) });
      }
    } else {
      const base = this.receiverHead(recv, scope, cls);
      if (method === 'new' && base) {
        ref = base;
        role = 'new';
      } else if (base) ref = { head: base.head, path: [...base.path, method] };
      // Lời gọi bên trong bên nhận (Foo.new.call, a.b().c) cũng được ghi.
      if (recv.type === 'call' || !base) this.visit(recv, fromId, scope, cls);
      if (base?.head.type === 'name' || base?.head.type === 'typed') {
        // Job: OrderJob.perform_later -> OrderJob#perform; Sidekiq perform_async.
        if (/^perform_(later|now|async|in|at)$/.test(method)) this.ctx.addRef(fromId, { head: base.head, path: [...base.path, 'perform'] }, 'call', call);
        const access = AR_WRITES.has(method) ? 'writes' : AR_READS.has(method) ? 'reads' : undefined;
        if (access) this.ctx.addDb(fromId, access, { type: 'model', ref: { head: base.head, path: base.path } }, call);
        if (base.head.type === 'name' && HTTP_CLIENT_CONSTS.has(base.head.name) && HTTP_VERBS.has(method)) {
          const url = this.urlOf(list[0]);
          if (url) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: { method: method.toUpperCase(), ...url } });
        }
      }
      // Chuỗi: Order.where(...).update_all(...) -> ghi.
      if (recv.type === 'call' && (AR_WRITES.has(method) || AR_READS.has(method))) {
        let root: SyntaxNode | null = recv;
        while (root?.type === 'call' && root.childForFieldName('receiver')?.type === 'call') root = root.childForFieldName('receiver');
        const model = constName(root?.childForFieldName('receiver'));
        if (model && !base) {
          const [head, ...path] = model.split('.');
          if (head) this.ctx.addDb(fromId, AR_WRITES.has(method) ? 'writes' : 'reads', { type: 'model', ref: { head: { type: 'name', name: head }, path } }, call);
        }
      }
      // Faraday / client: conn.get('/x')
      if (recv.type === 'identifier' && /^(conn|connection|client|http|faraday)$/.test(recv.text) && HTTP_VERBS.has(method)) {
        const url = this.urlOf(list[0]);
        if (url) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: { method: method.toUpperCase(), ...url } });
      }
    }
    if (ref && methodNode) this.ctx.addRef(fromId, ref, role, methodNode);
    for (const a of list) this.visit(a, fromId, scope, cls);
    if (block) this.visit(block, fromId, new Map(scope), cls);
  }

  private urlOf(node: SyntaxNode | undefined): { path: string; prefixUnknown: boolean } | undefined {
    if (!node) return undefined;
    const lit = literalString(node);
    if (lit !== undefined) return templatePath(lit, /#\{[^}]*\}/);
    if (node.type === 'string') return templatePath(node.text.slice(1, -1), /#\{[^}]*\}/);
    return undefined;
  }

  // ---------- Rails routes ----------

  private routes(block: SyntaxNode, rc: RouteCtx, fromId: string): void {
    const body = block.childForFieldName('body') ?? block;
    for (const c of namedChildren(body)) {
      if (c.type === 'call' && !c.childForFieldName('receiver')) this.routeCall(c, rc, fromId);
    }
  }

  private addRoute(verb: string, path: string, target: { controller: string; action: string } | undefined, at: SyntaxNode, fromId: string): void {
    const qualifiedName = `${verb} ${joinRoutePath(path)}`;
    const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: at, parentId: fromId });
    if (!target) return;
    // 'admin/users' -> Admin::UsersController
    const parts = camelize(target.controller).split('::');
    parts[parts.length - 1] = `${parts[parts.length - 1] ?? ''}Controller`;
    const [head, ...rest] = parts;
    if (head) this.ctx.addRef(routeId, { head: { type: 'name', name: head }, path: [...rest, target.action] }, 'handler', at);
  }

  /** 'admin/users#index' -> { controller: 'admin/users', action: 'index' } (thêm module của namespace). */
  private target(spec: string | undefined, rc: RouteCtx): { controller: string; action: string } | undefined {
    const m = spec ? /^([\w/]+)#(\w+)$/.exec(spec) : null;
    if (!m?.[1] || !m[2]) return undefined;
    return { controller: [...rc.modules, m[1]].join('/'), action: m[2] };
  }

  private routeCall(call: SyntaxNode, rc: RouteCtx, fromId: string): void {
    const method = call.childForFieldName('method')?.text ?? '';
    const list = args(call);
    const block = call.childForFieldName('block');
    if (method === 'namespace' || method === 'scope') {
      const name = symbolOrString(list[0]);
      const path = method === 'namespace' ? (name ?? '') : (pairValue(list, 'path') ? symbolOrString(pairValue(list, 'path')) : name) ?? '';
      const mod = method === 'namespace' ? name : symbolOrString(pairValue(list, 'module'));
      if (block) this.routes(block, { ...rc, path: joinRoutePath(rc.path, path), modules: mod ? [...rc.modules, mod] : rc.modules }, fromId);
      return;
    }
    if (method === 'resources' || method === 'resource') {
      const plural = method === 'resources';
      const only = pairValue(list, 'only');
      const except = symbols(pairValue(list, 'except'));
      const controllerOpt = symbolOrString(pairValue(list, 'controller'));
      // param: :slug -> /articles/:slug, lồng: /articles/:article_slug
      const param = symbolOrString(pairValue(list, 'param')) ?? 'id';
      for (const a of list) {
        const name = a.type === 'simple_symbol' || a.type === 'string' ? symbolOrString(a) : undefined;
        if (!name) continue;
        const controller = [...rc.modules, controllerOpt ?? (plural ? name : pluralize(name))].join('/');
        const base = joinRoutePath(rc.path, name);
        const allowed = only ? symbols(only) : undefined;
        const seen = new Set<string>();
        for (const [verb, suffix, action] of RESOURCE_ACTIONS) {
          if (!plural && action === 'index') continue;
          if ((allowed && !allowed.includes(action)) || except.includes(action)) continue;
          const path = plural ? `${base}${suffix.replace(':id', `:${param}`)}` : `${base}${suffix.replace('/:id', '')}`;
          if (seen.has(`${verb} ${path}`)) continue;
          seen.add(`${verb} ${path}`);
          this.addRoute(verb, path, { controller, action }, call, fromId);
        }
        if (block) {
          const member = plural ? joinRoutePath(base, `:${param}`) : base;
          const nested = plural ? joinRoutePath(base, `:${singular(name)}_${param}`) : base;
          this.routes(block, { ...rc, path: nested, resource: { controller, member, collection: base } }, fromId);
        }
      }
      return;
    }
    if ((method === 'member' || method === 'collection') && block && rc.resource) {
      this.routes(block, { ...rc, on: method }, fromId);
      return;
    }
    if (method === 'root') {
      const spec = symbolOrString(pairValue(list, 'to')) ?? literalString(list[0]);
      this.addRoute('GET', rc.path || '/', this.target(spec, rc), call, fromId);
      return;
    }
    const verb = RAILS_VERBS[method];
    if (!verb) return;
    // get 'path', to: 'c#a' | get 'path' => 'c#a' | get :preview (trong member/collection)
    let path: string | undefined;
    let spec: string | undefined;
    const first = list[0];
    if (first?.type === 'pair' && first.childForFieldName('key')?.type !== 'hash_key_symbol') {
      path = symbolOrString(first.childForFieldName('key') ?? undefined);
      spec = symbolOrString(first.childForFieldName('value') ?? undefined);
    } else {
      path = symbolOrString(first);
      spec = symbolOrString(pairValue(list, 'to'));
      const action = symbolOrString(pairValue(list, 'action'));
      const controller = symbolOrString(pairValue(list, 'controller'));
      if (!spec && action) spec = `${controller ?? rc.resource?.controller.split('/').pop() ?? ''}#${action}`;
    }
    if (path === undefined) return;
    // get :feed, on: :collection
    const onOpt = symbolOrString(pairValue(list, 'on'));
    const on = rc.on ?? (onOpt === 'member' || onOpt === 'collection' ? onOpt : undefined);
    let base = rc.path;
    if (rc.resource && on) base = on === 'member' ? rc.resource.member : rc.resource.collection;
    let target = this.target(spec, rc);
    if (!target && rc.resource && on && /^\w+$/.test(path)) target = { controller: rc.resource.controller, action: path };
    if (!target && !spec && /^[\w]+\/\w+$/.test(path)) target = this.target(path.replace('/', '#'), rc);
    const verbs = method === 'match' ? symbols(pairValue(list, 'via')).map((v) => v.toUpperCase()) : [verb];
    for (const v of verbs.length > 0 ? verbs : ['ANY']) this.addRoute(v === 'ALL' ? 'ANY' : v, joinRoutePath(base, path), target, call, fromId);
  }
}

export const rubyAdapter: LanguageAdapter = {
  id: 'ruby',
  extensions: ['.rb', '.rake'],
  grammarFor: () => 'tree-sitter-ruby.wasm',
  extract(root, ctx) {
    new RubyWalker(ctx, root).run();
  },
};
