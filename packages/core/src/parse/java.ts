import { namedChildren, startLineOf, endLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { docBefore, literalString, templatePath } from './common.js';
import type { OutboundFact, Ref, RefHead, RefRole } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import { snakeCase } from './tsDb.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Java: class/interface/enum/record (lồng nhau), method, constructor, package và import.
 * Route: Spring MVC/WebFlux (`@RequestMapping` + `@GetMapping`...), JAX-RS (`@Path` + `@GET`), Micronaut.
 * Điểm vào message: `@KafkaListener`, `@RabbitListener`, `@JmsListener`, `@SqsListener`.
 * DB: JPA `@Entity`/`@Table`, Spring Data repository (`extends JpaRepository<Order, Long>`), MongoDB `@Document`,
 * SQL trong chuỗi (JdbcTemplate, `@Query(nativeQuery)`).
 * Ra ngoài: RestTemplate, WebClient, Feign client, KafkaTemplate, RabbitTemplate, JmsTemplate.
 */

const TYPE_DECLS = new Set(['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration', 'annotation_type_declaration']);

const SPRING_MAPPINGS: Record<string, string | undefined> = {
  GetMapping: 'GET', PostMapping: 'POST', PutMapping: 'PUT', DeleteMapping: 'DELETE', PatchMapping: 'PATCH', RequestMapping: undefined,
};
const JAXRS_VERBS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']);
const MICRONAUT_VERBS: Record<string, string> = { Get: 'GET', Post: 'POST', Put: 'PUT', Delete: 'DELETE', Patch: 'PATCH', Head: 'HEAD', Options: 'OPTIONS' };
const LISTENERS: Record<string, { kind: string; keys: string[] }> = {
  KafkaListener: { kind: 'KAFKA', keys: ['topics', 'value'] },
  RabbitListener: { kind: 'QUEUE', keys: ['queues', 'value'] },
  JmsListener: { kind: 'QUEUE', keys: ['destination', 'value'] },
  SqsListener: { kind: 'SQS', keys: ['value', 'queueNames'] },
};
const REPO_BASES = /^(JpaRepository|CrudRepository|PagingAndSortingRepository|ListCrudRepository|ListPagingAndSortingRepository|MongoRepository|ReactiveCrudRepository|ReactiveMongoRepository|R2dbcRepository|CoroutineCrudRepository|ElasticsearchRepository|Repository|JpaSpecificationExecutor|PanacheRepository|PanacheRepositoryBase)$/;
const REPO_READ = /^(find|get|read|query|count|exists|search|stream|load|select|list)/;
const REPO_WRITE = /^(save|delete|insert|update|remove|persist|merge|flush|create|upsert|deleteAll|truncate)/;
const REST_TEMPLATE: Record<string, string> = {
  getForObject: 'GET', getForEntity: 'GET', postForObject: 'POST', postForEntity: 'POST', postForLocation: 'POST', put: 'PUT',
  delete: 'DELETE', patchForObject: 'PATCH', headForHeaders: 'HEAD',
};
const WEB_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);

interface Annotation {
  name: string;
  node: SyntaxNode;
  /** Giá trị không tên (value) hoặc theo khoá. */
  values: Map<string, SyntaxNode[]>;
}

interface ClassCtx {
  id: string;
  qn: string;
  fields: Map<string, string>;
  feign?: string;
}

type Scope = Map<string, string | undefined>;

function typeName(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'type_identifier':
      return node.text;
    case 'scoped_type_identifier':
      return node.text.replace(/\s+/g, '');
    case 'generic_type':
      return typeName(node.namedChildren[0]);
    case 'array_type':
      return typeName(node.childForFieldName('element'));
    default:
      return undefined;
  }
}

/** Tham số kiểu đầu tiên của `JpaRepository<Order, Long>`. */
function firstTypeArg(node: SyntaxNode | null | undefined): string | undefined {
  if (node?.type !== 'generic_type') return undefined;
  const args = namedChildren(node).find((c) => c.type === 'type_arguments');
  return typeName(args ? namedChildren(args)[0] : undefined);
}

function annotations(owner: SyntaxNode): Annotation[] {
  const mods = namedChildren(owner).find((c) => c.type === 'modifiers');
  const out: Annotation[] = [];
  for (const a of mods ? namedChildren(mods) : []) {
    if (a.type !== 'annotation' && a.type !== 'marker_annotation') continue;
    const name = (a.childForFieldName('name')?.text ?? '').split('.').pop() ?? '';
    const values = new Map<string, SyntaxNode[]>();
    const argList = a.childForFieldName('arguments');
    for (const arg of argList ? namedChildren(argList) : []) {
      if (arg.type === 'element_value_pair') {
        const key = arg.childForFieldName('key')?.text ?? 'value';
        const v = arg.childForFieldName('value');
        if (v) values.set(key, flatten(v));
      } else values.set('value', flatten(arg));
    }
    out.push({ name, node: a, values });
  }
  return out;
}

function flatten(v: SyntaxNode): SyntaxNode[] {
  return v.type === 'element_value_array_initializer' ? namedChildren(v) : [v];
}

function strings(a: Annotation | undefined, ...keys: string[]): string[] {
  if (!a) return [];
  for (const k of keys) {
    const vs = a.values.get(k);
    if (vs) return vs.map((v) => literalString(v)).filter((s): s is string => s !== undefined);
  }
  return [];
}

function urlOf(node: SyntaxNode | undefined): { path: string; prefixUnknown: boolean } | undefined {
  if (!node) return undefined;
  const lit = literalString(node);
  if (lit !== undefined) return templatePath(lit, /\{[^}]*\}|%[sd]/);
  if (node.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+') {
    const right = literalString(node.childForFieldName('right'));
    if (right?.startsWith('/')) return { path: templatePath(right, /\{[^}]*\}/)?.path ?? right, prefixUnknown: true };
  }
  return undefined;
}

class JavaWalker {
  private readonly imports = new Map<string, string>();
  private readonly staticImports = new Set<string>();
  private micronaut = false;

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {}

  run(): void {
    let pkg = '';
    for (const node of namedChildren(this.root)) {
      if (node.type === 'package_declaration') pkg = namedChildren(node).find((c) => c.type === 'scoped_identifier' || c.type === 'identifier')?.text ?? '';
      else if (node.type === 'import_declaration') this.importDecl(node);
    }
    this.ctx.facts.package = pkg;
    for (const node of namedChildren(this.root)) if (TYPE_DECLS.has(node.type)) this.typeDecl(node, this.ctx.fileNodeId, '');
  }

  private importDecl(node: SyntaxNode): void {
    const isStatic = /^import\s+static\b/.test(node.text);
    const name = namedChildren(node).find((c) => c.type === 'scoped_identifier' || c.type === 'identifier')?.text ?? '';
    const wildcard = namedChildren(node).some((c) => c.type === 'asterisk');
    const line = startLineOf(node);
    if (name.startsWith('io.micronaut')) this.micronaut = true;
    const parts = name.split('.');
    if (wildcard) {
      if (!isStatic) this.ctx.facts.imports.push({ local: '*', source: name, imported: '*', line });
      return;
    }
    const last = parts[parts.length - 1] ?? name;
    if (isStatic) {
      // import static a.b.Util.helper -> helper = Util.helper trong package a.b
      const cls = parts[parts.length - 2] ?? '';
      this.staticImports.add(last);
      this.ctx.facts.imports.push({ local: last, source: parts.slice(0, -2).join('.'), imported: `${cls}.${last}`, line });
      return;
    }
    this.imports.set(last, name);
    this.ctx.facts.imports.push({ local: last, source: parts.slice(0, -1).join('.'), imported: last, line });
  }

  private typeDecl(node: SyntaxNode, parentId: string, prefix: string): void {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    const qn = prefix ? `${prefix}.${name}` : name;
    const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: qn, from: node, parentId, doc: docBefore(node) });
    const anns = annotations(node);
    const ann = (n: string) => anns.find((a) => a.name === n);

    // Kế thừa: extends / implements / interface extends.
    const supers: SyntaxNode[] = [];
    const superclass = node.childForFieldName('superclass');
    if (superclass) supers.push(...namedChildren(superclass));
    for (const c of namedChildren(node)) {
      if (c.type === 'super_interfaces' || c.type === 'extends_interfaces') {
        for (const list of namedChildren(c)) supers.push(...(list.type === 'type_list' ? namedChildren(list) : [list]));
      }
    }
    for (const s of supers) {
      const r = this.typeRef(s);
      if (r) this.ctx.addRef(id, r, 'extends', s);
      // Spring Data: interface OrderRepository extends JpaRepository<Order, Long>
      const base = typeName(s);
      const entity = firstTypeArg(s);
      if (base && entity && REPO_BASES.test(base)) {
        const er = this.typeRef(entity);
        if (er) (this.ctx.facts.modelAliases ??= []).push({ owner: id, entity: er });
      }
    }

    this.entity(anns, name, id, node);

    const cls: ClassCtx = { id, qn, fields: new Map() };
    const feign = ann('FeignClient');
    if (feign) cls.feign = strings(feign, 'path')[0] ?? '';
    // Tiền tố route của class.
    const springPrefix = strings(ann('RequestMapping'), 'value', 'path')[0];
    const jaxrsPrefix = strings(ann('Path'), 'value')[0];
    const micronautPrefix = this.micronaut ? strings(ann('Controller'), 'value')[0] : undefined;
    const isWeb = !!(ann('RestController') || ann('Controller') || springPrefix !== undefined || jaxrsPrefix !== undefined);
    const classPrefix = springPrefix ?? jaxrsPrefix ?? micronautPrefix ?? '';

    const body = node.childForFieldName('body');
    if (!body) return;
    // Field và component của record trước, để method dùng được kiểu.
    const params = node.childForFieldName('parameters');
    for (const p of params ? namedChildren(params) : []) {
      const t = typeName(p.childForFieldName('type'));
      const n = p.childForFieldName('name')?.text;
      if (t && n) cls.fields.set(n, t);
    }
    const members = namedChildren(body).flatMap((m) => (m.type === 'enum_body_declarations' ? namedChildren(m) : [m]));
    for (const m of members) {
      if (m.type !== 'field_declaration' && m.type !== 'constant_declaration') continue;
      const t = typeName(m.childForFieldName('type'));
      for (const d of namedChildren(m)) if (d.type === 'variable_declarator' && t) cls.fields.set(d.childForFieldName('name')?.text ?? '', t);
    }
    for (const m of members) {
      if (TYPE_DECLS.has(m.type)) this.typeDecl(m, id, qn);
      else if (m.type === 'method_declaration' || m.type === 'constructor_declaration' || m.type === 'compact_constructor_declaration') {
        this.method(m, cls, { isWeb, classPrefix });
      } else if (m.type === 'field_declaration' || m.type === 'constant_declaration') {
        this.visit(m, id, new Map(), cls);
      } else if (m.type === 'static_initializer' || m.type === 'block') {
        this.visit(m, id, new Map(), cls);
      } else if (m.type === 'enum_constant') {
        this.visit(m, id, new Map(), cls);
      }
    }
  }

  /** JPA `@Entity` (+ `@Table(name)`), MongoDB `@Document(collection)`. */
  private entity(anns: Annotation[], name: string, classId: string, node: SyntaxNode): void {
    const find = (n: string) => anns.find((a) => a.name === n);
    const entity = find('Entity');
    const doc = find('Document');
    let table: string | undefined;
    let store = 'jpa';
    if (entity || find('Table')) {
      table = strings(find('Table'), 'name', 'value')[0] ?? strings(entity, 'name')[0] ?? snakeCase(name);
      if (!entity && !find('Table')?.values.size) return;
    } else if (doc) {
      table = strings(doc, 'collection', 'value')[0] ?? name.charAt(0).toLowerCase() + name.slice(1);
      store = 'mongodb';
    }
    if (!table) return;
    this.ctx.facts.tables.push({ name: table, startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId, store });
  }

  private method(m: SyntaxNode, cls: ClassCtx, web: { isWeb: boolean; classPrefix: string }): void {
    const isCtor = m.type !== 'method_declaration';
    const name = isCtor ? 'constructor' : (m.childForFieldName('name')?.text ?? '');
    if (!name) return;
    const id = this.ctx.addSymbol({
      kind: 'method',
      name: isCtor ? (cls.qn.split('.').pop() ?? name) : name,
      qualifiedName: `${cls.qn}.${name}`,
      from: m,
      parentId: cls.id,
      doc: docBefore(m),
    });
    const scope: Scope = new Map();
    const params = m.childForFieldName('parameters');
    for (const p of params ? namedChildren(params) : []) {
      const n = p.childForFieldName('name')?.text ?? namedChildren(p).find((c) => c.type === 'variable_declarator')?.childForFieldName('name')?.text;
      if (n) scope.set(n, typeName(p.childForFieldName('type')));
    }
    const anns = annotations(m);
    // Interface @FeignClient là client gọi đi, không phải route.
    if (!this.ctx.isTest && cls.feign === undefined) this.entryPoints(anns, id, m, cls, web);
    if (cls.feign !== undefined) this.feignCall(anns, id, m, cls.feign);
    // @Query("SELECT ... FROM orders") trên repository.
    for (const a of anns) if (a.name === 'Query') for (const q of strings(a, 'value')) this.sql(q, id, a.node);
    this.visit(m.childForFieldName('body'), id, scope, cls);
  }

  private entryPoints(anns: Annotation[], methodId: string, m: SyntaxNode, cls: ClassCtx, web: { isWeb: boolean; classPrefix: string }): void {
    const add = (qualifiedName: string, at: SyntaxNode) => {
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: at, parentId: cls.id });
      this.ctx.addEdge(routeId, methodId, 'handles', at);
    };
    const jaxrsVerb = anns.find((a) => JAXRS_VERBS.has(a.name));
    for (const a of anns) {
      if (a.name in SPRING_MAPPINGS && (web.isWeb || a.name !== 'RequestMapping')) {
        const paths = strings(a, 'value', 'path');
        let verbs = SPRING_MAPPINGS[a.name] ? [SPRING_MAPPINGS[a.name] ?? 'ANY'] : (a.values.get('method') ?? []).map((v) => v.text.split('.').pop() ?? 'ANY');
        if (verbs.length === 0) verbs = ['ANY'];
        for (const p of paths.length > 0 ? paths : ['']) for (const v of verbs) add(`${v} ${joinRoutePath(web.classPrefix, p)}`, a.node);
      } else if (this.micronaut && MICRONAUT_VERBS[a.name]) {
        const paths = strings(a, 'value', 'uri');
        for (const p of paths.length > 0 ? paths : ['']) add(`${MICRONAUT_VERBS[a.name] ?? 'ANY'} ${joinRoutePath(web.classPrefix, p)}`, a.node);
      } else if (LISTENERS[a.name]) {
        const spec = LISTENERS[a.name];
        if (spec) for (const ch of strings(a, ...spec.keys)) add(`${spec.kind} ${ch}`, a.node);
      }
    }
    if (jaxrsVerb) {
      const sub = strings(anns.find((a) => a.name === 'Path'), 'value')[0] ?? '';
      add(`${jaxrsVerb.name} ${joinRoutePath(web.classPrefix, sub)}`, jaxrsVerb.node);
    }
    void m;
  }

  /** Method của interface `@FeignClient`: chính nó là lời gọi HTTP sang service khác. */
  private feignCall(anns: Annotation[], methodId: string, m: SyntaxNode, prefix: string): void {
    for (const a of anns) {
      if (!(a.name in SPRING_MAPPINGS)) continue;
      const verb = SPRING_MAPPINGS[a.name] ?? (a.values.get('method')?.[0]?.text.split('.').pop() ?? 'GET');
      for (const p of strings(a, 'value', 'path')) {
        const url = templatePath(joinRoutePath(prefix, p), /\{[^}]*\}/);
        if (url) this.ctx.facts.outbound.push({ from: methodId, line: startLineOf(m), http: { method: verb, path: url.path, prefixUnknown: true } });
      }
    }
  }

  private typeRef(node: SyntaxNode | string): Ref | undefined {
    const name = typeof node === 'string' ? node : typeName(node);
    if (!name || name === 'var') return undefined;
    const [head, ...path] = name.split('.');
    return head ? { head: { type: 'name', name: head }, path } : undefined;
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  /** Gốc + đường dẫn của biểu thức `a.b.c` (không gồm lời gọi). */
  private chain(expr: SyntaxNode, scope: Scope, cls: ClassCtx | undefined): { head: RefHead; path: string[] } | undefined {
    const path: string[] = [];
    let cur: SyntaxNode | null = expr;
    while (cur?.type === 'field_access') {
      const f = cur.childForFieldName('field');
      if (!f) return undefined;
      path.unshift(f.text);
      cur = cur.childForFieldName('object');
    }
    if (!cur) return undefined;
    if (cur.type === 'this') {
      const field = path[0];
      const ft = field ? cls?.fields.get(field) : undefined;
      if (ft && path.length >= 1) return { head: { type: 'typed', typeName: ft }, path: path.slice(1) };
      return { head: { type: 'this' }, path };
    }
    if (cur.type === 'super') return { head: { type: 'super' }, path };
    if (cur.type === 'identifier') {
      const n = cur.text;
      if (scope.has(n)) {
        const t = scope.get(n);
        return { head: t ? { type: 'typed', typeName: t } : { type: 'local', name: n }, path };
      }
      const ft = cls?.fields.get(n);
      if (ft) return { head: { type: 'typed', typeName: ft }, path };
      if (/^[a-z]/.test(n) && !this.imports.has(n)) return { head: { type: 'this' }, path: [n, ...path] };
      return { head: { type: 'name', name: n }, path };
    }
    return { head: { type: 'unknown' }, path };
  }

  private visit(node: SyntaxNode | null, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'method_invocation':
        this.invocation(node, fromId, scope, cls);
        return;
      case 'object_creation_expression': {
        const t = node.childForFieldName('type');
        const r = t ? this.typeRef(t) : undefined;
        if (r && t) this.ctx.addRef(fromId, r, 'new', t);
        this.visit(node.childForFieldName('arguments'), fromId, scope, cls);
        const body = namedChildren(node).find((c) => c.type === 'class_body');
        if (body) this.visit(body, fromId, new Map(scope), cls);
        return;
      }
      case 'local_variable_declaration': {
        const declared = typeName(node.childForFieldName('type'));
        for (const d of namedChildren(node)) {
          if (d.type !== 'variable_declarator') continue;
          const n = d.childForFieldName('name')?.text;
          const value = d.childForFieldName('value');
          const t = declared && declared !== 'var' ? declared : value?.type === 'object_creation_expression' ? typeName(value.childForFieldName('type')) : undefined;
          if (n) scope.set(n, t);
          this.visit(value, fromId, scope, cls);
        }
        return;
      }
      case 'enhanced_for_statement': {
        const n = node.childForFieldName('name')?.text;
        if (n) scope.set(n, typeName(node.childForFieldName('type')));
        this.visit(node.childForFieldName('value'), fromId, scope, cls);
        this.visit(node.childForFieldName('body'), fromId, scope, cls);
        return;
      }
      case 'lambda_expression': {
        const inner: Scope = new Map(scope);
        const params = node.childForFieldName('parameters');
        if (params?.type === 'identifier') inner.set(params.text, undefined);
        else for (const p of params ? params.descendantsOfType('identifier') : []) if (p) inner.set(p.text, undefined);
        this.visit(node.childForFieldName('body'), fromId, inner, cls);
        return;
      }
      case 'method_reference': {
        // Foo::bar, this::handle
        const kids = namedChildren(node);
        const target = kids[0];
        const name = kids[kids.length - 1]?.text;
        if (target && name && name !== 'new' && kids.length >= 2) {
          const base = target.type === 'this' ? { head: { type: 'this' } as RefHead, path: [] } : this.chain(target, scope, cls);
          if (base) this.ctx.addRef(fromId, { head: base.head, path: [...base.path, name] }, 'callback', node);
        }
        return;
      }
      case 'string_literal':
      case 'text_block':
        this.sql(literalString(node) ?? node.text.replace(/^"""|"""$/g, ''), fromId, node);
        return;
      case 'class_declaration':
      case 'interface_declaration':
      case 'enum_declaration':
      case 'record_declaration':
        // Class cục bộ trong method: lời gọi bên trong thuộc về method chứa nó.
        this.visit(node.childForFieldName('body'), fromId, new Map(scope), cls);
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, cls);
    }
  }

  private invocation(call: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const obj = call.childForFieldName('object');
    const nameNode = call.childForFieldName('name');
    const name = nameNode?.text ?? '';
    const argList = call.childForFieldName('arguments');
    const list = argList ? namedChildren(argList) : [];
    let ref: Ref | undefined;
    if (!obj) {
      ref = this.staticImports.has(name) ? { head: { type: 'name', name }, path: [] } : { head: { type: 'this' }, path: [name] };
    } else if (obj.type === 'identifier' || obj.type === 'field_access' || obj.type === 'this' || obj.type === 'super') {
      const base = this.chain(obj, scope, cls);
      if (base) ref = { head: base.head, path: [...base.path, name] };
    } else {
      ref = { head: { type: 'unknown' }, path: [name] };
      this.visit(obj, fromId, scope, cls);
    }
    if (ref && nameNode) this.ctx.addRef(fromId, ref, 'call' satisfies RefRole, nameNode);
    if (ref) this.repository(ref, name, fromId, call);
    this.outbound(call, obj, name, list, ref, fromId);
    for (const a of list) this.visit(a, fromId, scope, cls);
  }

  /** Lời gọi trên biến kiểu `*Repository`/`*Dao`: đọc/ghi bảng của model (qua alias Spring Data). */
  private repository(ref: Ref, method: string, fromId: string, at: SyntaxNode): void {
    if (ref.head.type !== 'typed' || ref.path.length !== 1) return;
    const t = ref.head.typeName;
    if (!/(Repository|Repo|Dao|DAO)$/.test(t)) return;
    const access = REPO_WRITE.test(method) ? 'writes' : REPO_READ.test(method) ? 'reads' : undefined;
    if (access) this.ctx.addDb(fromId, access, { type: 'model', ref: { head: ref.head, path: [] } }, at);
  }

  private outbound(call: SyntaxNode, obj: SyntaxNode | null, name: string, list: SyntaxNode[], ref: Ref | undefined, fromId: string): void {
    const recvType = ref?.head.type === 'typed' ? ref.head.typeName : '';
    const recvName = obj?.text.split('.').pop() ?? '';
    const push = (fact: Omit<OutboundFact, 'from' | 'line'>) => this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), ...fact });
    const is = (type: string, re: RegExp) => recvType === type || re.test(recvName);
    if (is('RestTemplate', /restTemplate$/i) || is('TestRestTemplate', /restTemplate$/i)) {
      let method = REST_TEMPLATE[name];
      if (name === 'exchange') method = list[1]?.text.split('.').pop();
      const url = urlOf(list[0]);
      if (method && url) push({ http: { method: method.toUpperCase(), ...url } });
      return;
    }
    // WebClient: webClient.get().uri("/x/{id}", id)
    if (name === 'uri' && obj?.type === 'method_invocation') {
      const verb = obj.childForFieldName('name')?.text ?? '';
      if (WEB_VERBS.has(verb)) {
        const url = urlOf(list[0]);
        if (url) push({ http: { method: verb.toUpperCase(), ...url } });
      }
      return;
    }
    // MockMvc: mockMvc.perform(get("/api/orders/1"))
    if (WEB_VERBS.has(name) && !obj && call.parent?.parent?.type === 'method_invocation' && call.parent.parent.childForFieldName('name')?.text === 'perform') {
      const url = urlOf(list[0]);
      if (url) push({ http: { method: name.toUpperCase(), ...url } });
      return;
    }
    const channel = (i: number) => literalString(list[i]);
    if ((is('KafkaTemplate', /kafkaTemplate$/i) && name === 'send') || (name === 'send' && /^kafka/i.test(recvName))) {
      const t = channel(0);
      if (t) push({ message: { channel: t, kinds: ['KAFKA'] } });
    } else if (is('RabbitTemplate', /rabbitTemplate$|amqpTemplate$/i) && name === 'convertAndSend') {
      const q = list.length >= 3 ? channel(1) : channel(0);
      if (q) push({ message: { channel: q, kinds: ['QUEUE'] } });
    } else if (is('JmsTemplate', /jmsTemplate$/i) && (name === 'convertAndSend' || name === 'send')) {
      const q = channel(0);
      if (q) push({ message: { channel: q, kinds: ['QUEUE'] } });
    } else if ((is('SqsTemplate', /sqsTemplate$|queueMessagingTemplate$/i) && (name === 'send' || name === 'convertAndSend'))) {
      const q = channel(0);
      if (q) push({ message: { channel: q, kinds: ['SQS'] } });
    }
  }
}

export const javaAdapter: LanguageAdapter = {
  id: 'java',
  extensions: ['.java'],
  grammarFor: () => 'tree-sitter-java.wasm',
  extract(root, ctx) {
    new JavaWalker(ctx, root).run();
  },
};
