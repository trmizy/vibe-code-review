import { namedChildren, startLineOf, endLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { docBefore, literalString, templatePath } from './common.js';
import type { OutboundFact, Ref, RefHead } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * C#: class/struct/interface/record/enum (lồng nhau), method, constructor, property, namespace + using.
 * Route: ASP.NET Core controller (`[Route("api/[controller]")]` + `[HttpGet("{id}")]`), minimal API
 * (`app.MapGet`, `MapGroup`), Azure Functions (`HttpTrigger`, `QueueTrigger`, `ServiceBusTrigger`, `TimerTrigger`).
 * DB: EF Core (`DbSet<T>` của DbContext, `[Table]`, `db.Orders.Where(...)`, `db.Set<T>()`), SQL trong chuỗi (Dapper, ADO.NET).
 * Ra ngoài: HttpClient (`GetAsync`, `PostAsJsonAsync`...).
 */

const TYPE_DECLS = new Set(['class_declaration', 'struct_declaration', 'interface_declaration', 'record_declaration', 'record_struct_declaration', 'enum_declaration']);
const HTTP_ATTRS: Record<string, string> = { HttpGet: 'GET', HttpPost: 'POST', HttpPut: 'PUT', HttpDelete: 'DELETE', HttpPatch: 'PATCH', HttpHead: 'HEAD', HttpOptions: 'OPTIONS' };
const MAP_METHODS: Record<string, string> = { MapGet: 'GET', MapPost: 'POST', MapPut: 'PUT', MapDelete: 'DELETE', MapPatch: 'PATCH', Map: 'ANY', MapMethods: 'ANY' };
const EF_READS = /^(Where|First|FirstOrDefault|Single|SingleOrDefault|Last|LastOrDefault|Any|All|Count|LongCount|Sum|Min|Max|Average|Find|ToList|ToArray|ToDictionary|Select|Include|OrderBy|OrderByDescending|AsNoTracking|AsQueryable|Skip|Take|FromSql|FromSqlRaw|FromSqlInterpolated|GroupBy|Join|Contains|ElementAt)(Async)?$/;
const EF_WRITES = /^(Add|AddRange|Remove|RemoveRange|Update|UpdateRange|Attach|AttachRange|ExecuteUpdate|ExecuteDelete)(Async)?$/;
const HTTP_CLIENT: Record<string, string> = {
  GetAsync: 'GET', GetStringAsync: 'GET', GetStreamAsync: 'GET', GetByteArrayAsync: 'GET', GetFromJsonAsync: 'GET',
  PostAsync: 'POST', PostAsJsonAsync: 'POST', PutAsync: 'PUT', PutAsJsonAsync: 'PUT', PatchAsync: 'PATCH', PatchAsJsonAsync: 'PATCH',
  DeleteAsync: 'DELETE', DeleteFromJsonAsync: 'DELETE',
};
const PREDEFINED = new Set(['Console', 'Math', 'String', 'Task', 'Guid', 'DateTime', 'Convert', 'Enumerable', 'Path', 'File', 'Directory', 'Environment', 'JsonSerializer', 'Debug', 'Trace']);

interface Attr {
  name: string;
  node: SyntaxNode;
  positional: SyntaxNode[];
  named: Map<string, SyntaxNode>;
}

interface ClassCtx {
  id: string;
  qn: string;
  name: string;
  fields: Map<string, string>;
}

type Scope = Map<string, string | undefined>;

function typeName(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'identifier':
      return node.text;
    case 'qualified_name':
      return node.text.replace(/\s+/g, '').replace(/^global::/, '');
    case 'generic_name':
      return namedChildren(node).find((c) => c.type === 'identifier')?.text;
    case 'nullable_type':
    case 'array_type':
      return typeName(node.namedChildren[0]);
    default:
      return undefined;
  }
}

function genericArg(node: SyntaxNode | null | undefined): string | undefined {
  if (node?.type !== 'generic_name') return undefined;
  const list = namedChildren(node).find((c) => c.type === 'type_argument_list');
  return typeName(list ? namedChildren(list)[0] : undefined);
}

function attributes(owner: SyntaxNode): Attr[] {
  const out: Attr[] = [];
  for (const list of namedChildren(owner)) {
    if (list.type !== 'attribute_list') continue;
    for (const a of namedChildren(list)) {
      if (a.type !== 'attribute') continue;
      const name = (a.childForFieldName('name')?.text ?? '').split('.').pop()?.replace(/Attribute$/, '') ?? '';
      const positional: SyntaxNode[] = [];
      const named = new Map<string, SyntaxNode>();
      const args = namedChildren(a).find((c) => c.type === 'attribute_argument_list');
      for (const arg of args ? namedChildren(args) : []) {
        const kids = namedChildren(arg);
        const value = kids[kids.length - 1];
        const m = /^(\w+)\s*[=:]/.exec(arg.text);
        if (m?.[1] && kids.length >= 2 && value) named.set(m[1], value);
        else if (value) positional.push(value);
      }
      out.push({ name, node: a, positional, named });
    }
  }
  return out;
}

/** Bỏ thẻ XML của doc comment C# (`<summary>`, `<param>`...). */
function cleanXmlDoc(doc: string | undefined): string | undefined {
  if (!doc) return undefined;
  const text = doc
    .replace(/<\/?(summary|remarks|returns|para|c|code|example)>/g, '')
    .replace(/<param name="(\w+)">/g, '$1: ')
    .replace(/<\/param>/g, '')
    .replace(/<see cref="([^"]+)"\s*\/>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l, i, all) => l !== '' || (i > 0 && all[i - 1] !== ''))
    .join('\n')
    .trim();
  return text || undefined;
}

function urlOf(node: SyntaxNode | undefined): { path: string; prefixUnknown: boolean } | undefined {
  if (!node) return undefined;
  let text = literalString(node);
  let interpolated = false;
  if (text === undefined && node.type === 'interpolated_string_expression') {
    text = node.text.replace(/^\$@?"|"$/g, '');
    interpolated = true;
  }
  if (text === undefined) return undefined;
  const absolute = /^[a-z][\w+.-]*:\/\//i.test(text);
  const relative = !absolute && !text.startsWith('/') && !text.startsWith('{');
  const url = templatePath(relative ? `/${text}` : text, interpolated ? /\{[^}]*\}/ : /\{[^}]*\}/);
  // Đường dẫn tương đối với BaseAddress: tiền tố không biết.
  return url ? { path: url.path, prefixUnknown: url.prefixUnknown || relative } : undefined;
}

class CSharpWalker {
  private readonly aliases = new Map<string, string>();
  /** Biến nhóm minimal API -> tiền tố (`var api = app.MapGroup("/api")`). */
  private prefixes = new Map<string, string>();
  private namespace: string | undefined;

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {}

  run(): void {
    this.container(this.root, this.ctx.fileNodeId, '');
    this.ctx.facts.package = this.namespace ?? '';
  }

  private container(node: SyntaxNode, parentId: string, prefix: string): void {
    for (const c of namedChildren(node)) {
      switch (c.type) {
        case 'using_directive':
          this.using(c);
          break;
        case 'file_scoped_namespace_declaration':
          this.namespace ??= typeName(c.childForFieldName('name'));
          this.container(c, parentId, prefix);
          break;
        case 'namespace_declaration':
          this.namespace ??= typeName(c.childForFieldName('name'));
          if (c.childForFieldName('body')) this.container(c.childForFieldName('body') as SyntaxNode, parentId, prefix);
          break;
        case 'global_statement':
          // Program.cs kiểu top-level: lời gọi thuộc về file.
          this.visit(c, this.ctx.fileNodeId, new Map(), undefined);
          break;
        default:
          if (TYPE_DECLS.has(c.type)) this.typeDecl(c, parentId, prefix);
      }
    }
  }

  private using(node: SyntaxNode): void {
    const line = startLineOf(node);
    const isStatic = /\busing\s+static\b/.test(node.text);
    const kids = namedChildren(node);
    const target = kids[kids.length - 1];
    const name = typeName(target) ?? target?.text ?? '';
    const alias = kids.length >= 2 && /=/.test(node.text) ? kids[0]?.text : undefined;
    if (alias) {
      const parts = name.split('.');
      this.aliases.set(alias, name);
      this.ctx.facts.imports.push({ local: alias, source: parts.slice(0, -1).join('.'), imported: parts[parts.length - 1] ?? name, line });
    } else if (!isStatic && name) this.ctx.facts.imports.push({ local: '*', source: name, imported: '*', line });
  }

  private typeDecl(node: SyntaxNode, parentId: string, prefix: string): void {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    const qn = prefix ? `${prefix}.${name}` : name;
    const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: qn, from: node, parentId, doc: cleanXmlDoc(docBefore(node)) });
    const attrs = attributes(node);
    const attr = (n: string) => attrs.find((a) => a.name === n);
    const bases = namedChildren(node).find((c) => c.type === 'base_list');
    let isDbContext = false;
    let isController = name.endsWith('Controller') || !!attr('ApiController');
    for (const b of bases ? namedChildren(bases) : []) {
      const t = typeName(b);
      if (!t) continue;
      if (/(^|\.)(Identity)?DbContext$/.test(t) || /DbContext$/.test(t)) isDbContext = true;
      if (/^(ControllerBase|Controller)$/.test(t)) isController = true;
      const r = this.typeRef(t);
      if (r) this.ctx.addRef(id, r, 'extends', b);
    }
    const table = literalString(attr('Table')?.positional[0]);
    if (table) this.ctx.facts.tables.push({ name: table, startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId: id, store: 'efcore' });

    const cls: ClassCtx = { id, qn, name, fields: new Map() };
    const body = node.childForFieldName('body');
    const members = body ? namedChildren(body) : [];
    // Record chính (primary constructor): tham số là field.
    const params = node.childForFieldName('parameters') ?? namedChildren(node).find((c) => c.type === 'parameter_list');
    for (const p of params ? namedChildren(params) : []) {
      const t = typeName(p.childForFieldName('type'));
      const n = p.childForFieldName('name')?.text;
      if (n && t) cls.fields.set(n, t);
    }
    for (const m of members) {
      if (m.type === 'field_declaration') {
        const decl = namedChildren(m).find((c) => c.type === 'variable_declaration');
        const t = typeName(decl?.childForFieldName('type'));
        for (const d of decl ? namedChildren(decl) : []) if (d.type === 'variable_declarator' && t) cls.fields.set(d.childForFieldName('name')?.text ?? '', t);
      } else if (m.type === 'property_declaration') {
        const typeNode = m.childForFieldName('type');
        const t = typeName(typeNode);
        const n = m.childForFieldName('name')?.text;
        if (n && t) cls.fields.set(n, t);
        // DbSet<Order> Orders: truy cập db.Orders = truy cập bảng của Order (mặc định tên bảng là Orders).
        if (isDbContext && n && t === 'DbSet') {
          const entity = genericArg(typeNode);
          const er = entity ? this.typeRef(entity) : undefined;
          if (er) (this.ctx.facts.modelAliases ??= []).push({ owner: id, member: n, entity: er, table: n, line: startLineOf(m) });
        }
      }
    }
    const routePrefix = isController ? this.controllerPrefix(attr('Route'), name) : undefined;
    for (const m of members) {
      if (TYPE_DECLS.has(m.type)) this.typeDecl(m, id, qn);
      else if (m.type === 'method_declaration' || m.type === 'constructor_declaration' || m.type === 'local_function_statement') this.method(m, cls, routePrefix);
      else if (m.type === 'property_declaration' || m.type === 'field_declaration') this.visit(m, id, new Map(), cls);
    }
  }

  private controllerPrefix(route: Attr | undefined, className: string): string {
    const template = literalString(route?.positional[0]) ?? '';
    return template.replace(/\[controller\]/gi, className.replace(/Controller$/, ''));
  }

  private method(m: SyntaxNode, cls: ClassCtx, routePrefix: string | undefined): void {
    const isCtor = m.type === 'constructor_declaration';
    const name = isCtor ? 'constructor' : (m.childForFieldName('name')?.text ?? '');
    if (!name) return;
    const id = this.ctx.addSymbol({
      kind: 'method',
      name: isCtor ? cls.name : name,
      qualifiedName: `${cls.qn}.${name}`,
      from: m,
      parentId: cls.id,
      doc: cleanXmlDoc(docBefore(m)),
    });
    const scope: Scope = new Map();
    const params = m.childForFieldName('parameters');
    for (const p of params ? namedChildren(params) : []) {
      const n = p.childForFieldName('name')?.text;
      if (n) scope.set(n, typeName(p.childForFieldName('type')));
    }
    if (!this.ctx.isTest) this.entryPoints(m, id, cls, routePrefix, params);
    this.prefixes = new Map();
    this.visit(m.childForFieldName('body'), id, scope, cls);
  }

  private entryPoints(m: SyntaxNode, methodId: string, cls: ClassCtx, routePrefix: string | undefined, params: SyntaxNode | null): void {
    const attrs = attributes(m);
    const add = (qualifiedName: string, at: SyntaxNode) => {
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: at, parentId: cls.id });
      this.ctx.addEdge(routeId, methodId, 'handles', at);
    };
    const methodName = m.childForFieldName('name')?.text ?? '';
    if (routePrefix !== undefined) {
      const methodRoute = literalString(attrs.find((a) => a.name === 'Route')?.positional[0]);
      for (const a of attrs) {
        const verb = HTTP_ATTRS[a.name];
        if (!verb) continue;
        const template = literalString(a.positional[0]) ?? methodRoute ?? '';
        const path = template.startsWith('/') || template.startsWith('~/') ? template.replace(/^~/, '') : joinRoutePath(routePrefix, template);
        add(`${verb} ${joinRoutePath(path.replace(/\[action\]/gi, methodName))}`, a.node);
      }
    }
    // Azure Functions: trigger nằm trên tham số.
    if (!attrs.some((a) => a.name === 'Function' || a.name === 'FunctionName')) return;
    for (const p of params ? namedChildren(params) : []) {
      for (const a of attributes(p)) {
        if (a.name === 'HttpTrigger') {
          const verbs = a.positional.map((v) => literalString(v)).filter((v): v is string => v !== undefined);
          const route = literalString(a.named.get('Route')) ?? methodName;
          for (const v of verbs.length > 0 ? verbs : ['ANY']) add(`${v.toUpperCase()} ${joinRoutePath('/api', route)}`, a.node);
        } else if (a.name === 'QueueTrigger' || a.name === 'ServiceBusTrigger') {
          const q = literalString(a.positional[0]);
          if (q) add(`QUEUE ${q}`, a.node);
        } else if (a.name === 'TimerTrigger') {
          add(`SCHEDULE ${methodName}`, a.node);
        } else if (a.name === 'EventHubTrigger' || a.name === 'KafkaTrigger') {
          const t = literalString(a.positional[0]);
          if (t) add(`${a.name === 'KafkaTrigger' ? 'KAFKA' : 'EVENT'} ${t}`, a.node);
        }
      }
    }
  }

  private typeRef(name: string): Ref | undefined {
    if (!name || name === 'var') return undefined;
    const full = this.aliases.get(name) ?? name;
    const [head, ...path] = (this.aliases.has(name) ? name : full).split('.');
    return head ? { head: { type: 'name', name: head }, path } : undefined;
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  private chain(expr: SyntaxNode, scope: Scope, cls: ClassCtx | undefined): { head: RefHead; path: string[] } | undefined {
    const path: string[] = [];
    let cur: SyntaxNode | null = expr;
    while (cur?.type === 'member_access_expression') {
      const n = cur.childForFieldName('name');
      if (!n) return undefined;
      path.unshift(typeName(n) ?? n.text);
      cur = cur.childForFieldName('expression');
    }
    if (!cur) return undefined;
    if (cur.type === 'this_expression' || cur.type === 'this') {
      const ft = path[0] ? cls?.fields.get(path[0]) : undefined;
      return ft ? { head: { type: 'typed', typeName: ft }, path: path.slice(1) } : { head: { type: 'this' }, path };
    }
    if (cur.type === 'base_expression' || cur.type === 'base') return { head: { type: 'super' }, path };
    if (cur.type === 'identifier' || cur.type === 'generic_name') {
      const n = typeName(cur) ?? cur.text;
      if (scope.has(n)) {
        const t = scope.get(n);
        return { head: t ? { type: 'typed', typeName: t } : { type: 'local', name: n }, path };
      }
      const ft = cls?.fields.get(n);
      if (ft) return { head: { type: 'typed', typeName: ft }, path };
      if (PREDEFINED.has(n)) return { head: { type: 'global', name: n }, path };
      if (/^[a-z_]/.test(n)) return { head: cls ? { type: 'this' } : { type: 'local', name: n }, path: cls ? [n, ...path] : path };
      return { head: { type: 'name', name: n }, path };
    }
    if (cur.type === 'predefined_type') return { head: { type: 'global', name: cur.text }, path };
    return { head: { type: 'unknown' }, path };
  }

  private visit(node: SyntaxNode | null, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'invocation_expression':
        this.invocation(node, fromId, scope, cls);
        return;
      case 'object_creation_expression': {
        const t = typeName(node.childForFieldName('type'));
        const r = t ? this.typeRef(t) : undefined;
        if (r) this.ctx.addRef(fromId, r, 'new', node);
        for (const c of namedChildren(node)) if (c.type !== 'identifier' && c.type !== 'generic_name' && c.type !== 'qualified_name') this.visit(c, fromId, scope, cls);
        return;
      }
      case 'variable_declaration': {
        const declared = typeName(node.childForFieldName('type'));
        for (const d of namedChildren(node)) {
          if (d.type !== 'variable_declarator') continue;
          const n = d.childForFieldName('name')?.text;
          const value = namedChildren(d).find((c) => c.type !== 'identifier' && c.type !== 'bracketed_argument_list');
          const valueType =
            value?.type === 'object_creation_expression' ? typeName(value.childForFieldName('type')) : undefined;
          if (n) scope.set(n, declared && declared !== 'var' ? declared : valueType);
          // var api = app.MapGroup("/api")
          const call = value?.type === 'invocation_expression' ? value : undefined;
          const fn = call?.childForFieldName('function');
          if (n && fn?.type === 'member_access_expression' && fn.childForFieldName('name')?.text === 'MapGroup') {
            const p = literalString(this.args(call as SyntaxNode)[0]);
            if (p !== undefined) this.prefixes.set(n, joinRoutePath(this.prefixOf(fn.childForFieldName('expression')), p));
          }
          this.visit(value ?? null, fromId, scope, cls);
        }
        return;
      }
      case 'foreach_statement': {
        const n = node.childForFieldName('left')?.text;
        if (n) scope.set(n, typeName(node.childForFieldName('type')));
        this.visit(node.childForFieldName('right'), fromId, scope, cls);
        this.visit(node.childForFieldName('body'), fromId, scope, cls);
        return;
      }
      case 'lambda_expression': {
        const inner: Scope = new Map(scope);
        for (const p of node.descendantsOfType(['implicit_parameter', 'parameter'])) {
          const n = p?.type === 'implicit_parameter' ? p.text : p?.childForFieldName('name')?.text;
          if (n) inner.set(n, p?.type === 'parameter' ? typeName(p.childForFieldName('type')) : undefined);
        }
        this.visit(node.childForFieldName('body'), fromId, inner, cls);
        return;
      }
      case 'string_literal':
      case 'verbatim_string_literal':
      case 'raw_string_literal':
        this.sql(literalString(node) ?? node.text.replace(/^@?"+|"+$/g, ''), fromId, node);
        return;
      case 'local_function_statement':
        this.visit(node.childForFieldName('body'), fromId, new Map(scope), cls);
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, cls);
    }
  }

  private args(call: SyntaxNode): SyntaxNode[] {
    const list = call.childForFieldName('arguments');
    return (list ? namedChildren(list) : []).map((a) => (a.type === 'argument' ? (a.namedChildren[a.namedChildren.length - 1] ?? a) : a));
  }

  private prefixOf(recv: SyntaxNode | null): string {
    return recv?.type === 'identifier' ? (this.prefixes.get(recv.text) ?? '') : '';
  }

  private invocation(call: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const fn = call.childForFieldName('function');
    const list = this.args(call);
    if (!fn) return;
    if (!this.ctx.isTest && this.minimalApi(call, fn, list, fromId, scope, cls)) return;
    let ref: Ref | undefined;
    let nameNode: SyntaxNode | null = null;
    if (fn.type === 'identifier' || fn.type === 'generic_name') {
      const n = typeName(fn) ?? fn.text;
      nameNode = fn;
      ref = cls ? { head: { type: 'this' }, path: [n] } : { head: { type: 'name', name: n }, path: [] };
    } else if (fn.type === 'member_access_expression') {
      nameNode = fn.childForFieldName('name');
      const base = this.chain(fn, scope, cls);
      if (base) ref = { head: base.head, path: base.path };
      const inner = fn.childForFieldName('expression');
      if (inner && inner.type !== 'identifier' && inner.type !== 'member_access_expression' && inner.type !== 'this_expression') this.visit(inner, fromId, scope, cls);
      if (inner?.type === 'member_access_expression') this.visitInner(inner, fromId, scope, cls);
    } else this.visit(fn, fromId, scope, cls);
    if (ref && nameNode && ref.head.type !== 'global') this.ctx.addRef(fromId, ref, 'call', nameNode);
    this.efCore(call, fn, fromId, scope, cls);
    this.outbound(call, fn, list, ref, fromId);
    for (const a of list) {
      if (a.type === 'identifier' && !scope.has(a.text) && /^[A-Z]/.test(a.text) && cls) {
        this.ctx.addRef(fromId, { head: { type: 'this' }, path: [a.text] }, 'callback', a);
      } else this.visit(a, fromId, scope, cls);
    }
  }

  /** Phần trong chuỗi `a.B().C.D()`: lời gọi lồng bên trong. */
  private visitInner(node: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    let cur: SyntaxNode | null = node;
    while (cur?.type === 'member_access_expression') cur = cur.childForFieldName('expression');
    if (cur && cur.type !== 'identifier' && cur.type !== 'this_expression') this.visit(cur, fromId, scope, cls);
  }

  /** `app.MapGet("/orders/{id}", handler)`, kể cả nhóm `MapGroup`. */
  private minimalApi(call: SyntaxNode, fn: SyntaxNode, list: SyntaxNode[], fromId: string, scope: Scope, cls: ClassCtx | undefined): boolean {
    if (fn.type !== 'member_access_expression') return false;
    const method = fn.childForFieldName('name')?.text ?? '';
    let verb = MAP_METHODS[method];
    const path = literalString(list[0]);
    if (!verb || path === undefined || list.length < 2) return false;
    let handlers = list.slice(1);
    if (method === 'MapMethods') {
      const methods = list[1]?.descendantsOfType(['string_literal']).map((s) => (s ? literalString(s) : undefined)).filter(Boolean) ?? [];
      verb = methods.length === 1 ? (methods[0] ?? 'ANY').toUpperCase() : 'ANY';
      handlers = list.slice(2);
    }
    const qualifiedName = `${verb} ${joinRoutePath(this.prefixOf(fn.childForFieldName('expression')), path)}`;
    const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: call, parentId: fromId });
    for (const h of handlers) {
      if (h.type === 'identifier' || h.type === 'member_access_expression') {
        const base = this.chain(h, scope, cls);
        const ref = base && h.type === 'identifier' && !cls ? { head: { type: 'name', name: h.text } as RefHead, path: [] } : base;
        if (ref) this.ctx.addRef(routeId, ref, 'handler', h);
      } else this.visit(h, routeId, scope, cls);
    }
    return true;
  }

  /** EF Core: `db.Orders.Where(...)`, `db.Orders.Add(o)`, `db.Set<Order>().ToList()`. */
  private efCore(call: SyntaxNode, fn: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    if (fn.type !== 'member_access_expression') return;
    const op = fn.childForFieldName('name')?.text ?? '';
    const access = EF_WRITES.test(op) ? 'writes' : EF_READS.test(op) ? 'reads' : undefined;
    if (!access) return;
    const target = fn.childForFieldName('expression');
    if (target?.type === 'member_access_expression') {
      const member = target.childForFieldName('name')?.text;
      const owner = target.childForFieldName('expression');
      const base = owner ? this.chain(owner, scope, cls) : undefined;
      if (member && /^[A-Z]/.test(member) && base?.head.type === 'typed' && base.path.length === 0) {
        this.ctx.addDb(fromId, access, { type: 'model', ref: { head: base.head, path: [] }, member }, call);
      }
    } else if (target?.type === 'invocation_expression') {
      const inner = target.childForFieldName('function');
      const name = inner?.type === 'member_access_expression' ? inner.childForFieldName('name') : null;
      if (name?.type === 'generic_name' && typeName(name) === 'Set') {
        const entity = genericArg(name);
        if (entity) this.ctx.addDb(fromId, access, { type: 'model', ref: { head: { type: 'typed', typeName: entity }, path: [] } }, call);
      }
    }
  }

  private outbound(call: SyntaxNode, fn: SyntaxNode, list: SyntaxNode[], ref: Ref | undefined, fromId: string): void {
    if (fn.type !== 'member_access_expression') return;
    const op = fn.childForFieldName('name')?.text ?? '';
    const method = HTTP_CLIENT[op];
    if (!method) return;
    const recvType = ref?.head.type === 'typed' ? ref.head.typeName : '';
    const recv = fn.childForFieldName('expression')?.text ?? '';
    if (recvType !== 'HttpClient' && !/(http|client)\w*$/i.test(recv)) return;
    const url = urlOf(list[0]);
    if (url) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), http: { method, ...url } } satisfies OutboundFact);
  }
}

export const csharpAdapter: LanguageAdapter = {
  id: 'csharp',
  extensions: ['.cs'],
  grammarFor: () => 'tree-sitter-c-sharp.wasm',
  extract(root, ctx) {
    new CSharpWalker(ctx, root).run();
  },
};
