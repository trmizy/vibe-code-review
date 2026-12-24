import { namedChildren, startLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { docBefore, literalString } from './common.js';
import type { Ref, RefHead } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * C/C++ (một grammar C++ cho cả .c/.h): hàm, class/struct, method trong class và định nghĩa ngoài class
 * (`void A::f() {}`), namespace (không đưa vào tên: liên kết theo tên trong cả repo như linker), `#include "x.h"`.
 * Route: cpp-httplib (`svr.Get("/x", h)`), Crow (`CROW_ROUTE(app, "/x")`). DB: SQL trong chuỗi.
 */

const CROW_ROUTE = /(^|::)CROW_(BP_)?ROUTE$/;
const HTTPLIB_VERBS: Record<string, string> = { Get: 'GET', Post: 'POST', Put: 'PUT', Delete: 'DELETE', Patch: 'PATCH', Options: 'OPTIONS' };
/** Namespace/thư viện chuẩn: tên bắt đầu bằng chúng là bên ngoài. */
const EXTERNAL_NS = new Set(['std', 'boost', 'absl', 'fmt', 'spdlog', 'Qt', 'cv', 'Eigen', 'nlohmann', 'grpc', 'google']);

interface ClassCtx {
  id: string;
  qn: string;
  name: string;
  fields: Map<string, string>;
  members: Set<string>;
}

type Scope = Map<string, string | undefined>;

function typeName(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'type_identifier':
      return node.text;
    case 'qualified_identifier':
    case 'template_type': {
      const name = node.childForFieldName('name');
      // std::shared_ptr<Repo> -> Repo
      if (node.type === 'template_type' && /(^|::)(shared_ptr|unique_ptr|weak_ptr|optional)$/.test(name?.text ?? '')) {
        const args = node.childForFieldName('arguments');
        return typeName(args ? args.namedChildren[0]?.namedChildren[0] ?? args.namedChildren[0] : undefined);
      }
      if (node.type === 'qualified_identifier') {
        const scope = node.childForFieldName('scope')?.text ?? '';
        if (EXTERNAL_NS.has(scope.split('::')[0] ?? '')) return undefined;
      }
      return typeName(name);
    }
    case 'type_descriptor':
      return typeName(node.childForFieldName('type'));
    default:
      return undefined;
  }
}

/** Đi xuống declarator lồng (con trỏ, tham chiếu) tới function_declarator. */
function functionDeclarator(node: SyntaxNode | null): SyntaxNode | undefined {
  let cur = node;
  while (cur && cur.type !== 'function_declarator') cur = cur.childForFieldName('declarator');
  return cur ?? undefined;
}

/** Tên của declarator biến (bỏ con trỏ, tham chiếu, mảng, init). */
function declName(node: SyntaxNode | null): string | undefined {
  let cur = node;
  while (cur && cur.type !== 'identifier' && cur.type !== 'field_identifier') cur = cur.childForFieldName('declarator') ?? cur.namedChildren[0] ?? null;
  return cur?.text;
}

class CppWalker {
  private readonly classes = new Map<string, ClassCtx>();

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {}

  run(): void {
    this.ctx.facts.package = '';
    this.items(this.root, this.ctx.fileNodeId);
  }

  private items(container: SyntaxNode, parentId: string): void {
    for (const c of namedChildren(container)) {
      switch (c.type) {
        case 'preproc_include': {
          const path = c.childForFieldName('path');
          const src = path?.type === 'string_literal' ? literalString(path) : undefined;
          // resolveFile thử tương đối với file trước, rồi theo hậu tố đường dẫn trong repo (thư mục include/).
          if (src) this.ctx.facts.imports.push({ local: '', source: src, imported: '*', line: startLineOf(c) });
          break;
        }
        case 'namespace_definition':
        case 'linkage_specification': {
          const body = c.childForFieldName('body');
          if (body) this.items(body, parentId);
          break;
        }
        case 'preproc_ifdef':
        case 'preproc_if':
        case 'preproc_else':
        case 'preproc_elif':
          this.items(c, parentId);
          break;
        case 'class_specifier':
        case 'struct_specifier':
          this.classSpec(c, c, parentId);
          break;
        case 'declaration':
        case 'type_definition':
        case 'template_declaration': {
          // class X {...}; typedef struct {...} Y; template<...> class Z {...}
          const spec = namedChildren(c).find((k) => (k.type === 'class_specifier' || k.type === 'struct_specifier') && k.childForFieldName('body'));
          if (spec) this.classSpec(spec, c, parentId, c.type === 'type_definition' ? declName(c.childForFieldName('declarator')) : undefined);
          const fn = namedChildren(c).find((k) => k.type === 'function_definition');
          if (fn) this.functionDef(fn, parentId, undefined);
          break;
        }
        case 'function_definition':
          this.functionDef(c, parentId, undefined);
          break;
        default:
          break;
      }
    }
  }

  private classSpec(spec: SyntaxNode, anchor: SyntaxNode, parentId: string, alias?: string): void {
    const body = spec.childForFieldName('body');
    // template specialization `X<true>` dùng chung tên với template gốc (addSymbol thêm ~n).
    const name = spec.childForFieldName('name')?.text.replace(/<[\s\S]*>$/, '').split('::').pop() ?? alias;
    if (!body || !name) return;
    const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: name, from: anchor, parentId, doc: docBefore(anchor) });
    const cls: ClassCtx = { id, qn: name, name, fields: new Map(), members: new Set() };
    this.classes.set(name, cls);
    const bases = namedChildren(spec).find((k) => k.type === 'base_class_clause');
    for (const b of bases ? namedChildren(bases) : []) {
      const t = typeName(b);
      if (t) this.ctx.addRef(id, { head: { type: 'name', name: t }, path: [] }, 'extends', b);
    }
    for (const m of namedChildren(body)) {
      if (m.type === 'field_declaration') {
        const fd = functionDeclarator(m.childForFieldName('declarator'));
        if (fd) {
          const n = fd.childForFieldName('declarator')?.text;
          if (n) cls.members.add(n);
        } else {
          const t = typeName(m.childForFieldName('type'));
          for (const d of namedChildren(m)) {
            if (d.type === 'field_identifier' || d.type === 'pointer_declarator' || d.type === 'reference_declarator' || d.type === 'init_declarator') {
              const n = declName(d);
              if (n && t) cls.fields.set(n, t);
            }
          }
        }
      } else if (m.type === 'function_definition' || m.type === 'declaration') {
        const fd = functionDeclarator(m.childForFieldName('declarator'));
        const n = fd?.childForFieldName('declarator')?.text;
        if (n) cls.members.add(n);
      }
    }
    for (const m of namedChildren(body)) {
      if (m.type === 'function_definition') this.functionDef(m, id, cls);
      else if (m.type === 'template_declaration') {
        const fn = namedChildren(m).find((k) => k.type === 'function_definition');
        if (fn) this.functionDef(fn, id, cls);
      } else if (m.type === 'class_specifier' || m.type === 'struct_specifier') this.classSpec(m, m, id);
    }
  }

  private functionDef(node: SyntaxNode, parentId: string, inClass: ClassCtx | undefined): void {
    const fd = functionDeclarator(node.childForFieldName('declarator'));
    const target = fd?.childForFieldName('declarator');
    if (!fd || !target) return;
    let cls = inClass;
    let name: string;
    if (target.type === 'qualified_identifier') {
      // void OrderService::create(...) {}
      const parts = target.text.split('::');
      name = parts[parts.length - 1] ?? target.text;
      const owner = parts[parts.length - 2] ?? '';
      cls ??= this.classes.get(owner) ?? { id: this.ctx.fileNodeId, qn: owner, name: owner, fields: new Map(), members: new Set() };
    } else name = target.text;
    if (name.startsWith('~') || name.startsWith('operator')) return;
    const qnName = cls && name === cls.name ? 'constructor' : name;
    const id = this.ctx.addSymbol({
      kind: cls ? 'method' : 'function',
      name,
      qualifiedName: cls ? `${cls.qn}.${qnName}` : name,
      from: node,
      parentId: cls && cls.id !== this.ctx.fileNodeId ? cls.id : parentId,
      doc: docBefore(node),
    });
    const scope: Scope = new Map();
    const params = fd.childForFieldName('parameters');
    for (const p of params ? namedChildren(params) : []) {
      const n = declName(p.childForFieldName('declarator'));
      if (n) scope.set(n, typeName(p.childForFieldName('type')));
    }
    this.visit(node.childForFieldName('body'), id, scope, cls);
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  /** `a::b::C::f` -> bỏ namespace viết thường ở đầu; `std::x` -> bên ngoài. */
  private qualifiedRef(text: string): Ref | undefined {
    const parts = text.replace(/<[^<>]*>/g, '').split('::').filter(Boolean);
    if (EXTERNAL_NS.has(parts[0] ?? '')) return { head: { type: 'global', name: parts[0] ?? '' }, path: parts.slice(1) };
    while (parts.length > 1 && /^[a-z_]/.test(parts[0] ?? '') && !this.classes.has(parts[0] ?? '')) parts.shift();
    const [head, ...path] = parts;
    return head ? { head: { type: 'name', name: head }, path } : undefined;
  }

  private receiver(node: SyntaxNode, scope: Scope, cls: ClassCtx | undefined): { head: RefHead; path: string[] } | undefined {
    if (node.type === 'this') return { head: { type: 'this' }, path: [] };
    if (node.type === 'identifier') {
      if (scope.has(node.text)) {
        const t = scope.get(node.text);
        return { head: t ? { type: 'typed', typeName: t } : { type: 'local', name: node.text }, path: [] };
      }
      const ft = cls?.fields.get(node.text);
      if (ft) return { head: { type: 'typed', typeName: ft }, path: [] };
      // Trong method: tên lạ làm receiver gần như chắc là field khai báo ở header (repo_->save()).
      if (cls && /^[a-z_]\w*$/.test(node.text)) return { head: { type: 'this' }, path: [node.text] };
      return { head: { type: 'local', name: node.text }, path: [] };
    }
    if (node.type === 'field_expression') {
      const inner = node.childForFieldName('argument');
      const field = node.childForFieldName('field')?.text ?? '';
      if (inner?.type === 'this') {
        const ft = cls?.fields.get(field);
        return ft ? { head: { type: 'typed', typeName: ft }, path: [] } : { head: { type: 'this' }, path: [field] };
      }
      const base = inner ? this.receiver(inner, scope, cls) : undefined;
      return base ? { head: base.head, path: [...base.path, field] } : undefined;
    }
    if (node.type === 'parenthesized_expression' || node.type === 'pointer_expression') {
      const inner = node.namedChildren[node.namedChildren.length - 1];
      return inner ? this.receiver(inner, scope, cls) : undefined;
    }
    return undefined;
  }

  private visit(node: SyntaxNode | null, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'call_expression':
        this.call(node, fromId, scope, cls);
        return;
      case 'declaration': {
        const declared = typeName(node.childForFieldName('type'));
        for (const d of namedChildren(node)) {
          if (d.type === 'init_declarator' || d.type === 'identifier' || d.type === 'pointer_declarator' || d.type === 'reference_declarator') {
            const n = declName(d);
            const value = d.type === 'init_declarator' ? d.childForFieldName('value') : null;
            const vt = value?.type === 'new_expression' ? typeName(value.childForFieldName('type')) : undefined;
            if (n) scope.set(n, declared ?? vt);
            this.visit(value, fromId, scope, cls);
          }
        }
        return;
      }
      case 'new_expression': {
        const t = typeName(node.childForFieldName('type'));
        if (t) this.ctx.addRef(fromId, { head: { type: 'name', name: t }, path: [] }, 'new', node);
        this.visit(node.childForFieldName('arguments'), fromId, scope, cls);
        return;
      }
      case 'lambda_expression': {
        const inner: Scope = new Map(scope);
        const params = node.childForFieldName('declarator')?.childForFieldName('parameters');
        for (const p of params ? namedChildren(params) : []) {
          const n = declName(p.childForFieldName('declarator'));
          if (n) inner.set(n, typeName(p.childForFieldName('type')));
        }
        this.visit(node.childForFieldName('body'), fromId, inner, cls);
        return;
      }
      case 'string_literal':
      case 'raw_string_literal':
      case 'concatenated_string':
        this.sql(node.type === 'concatenated_string' ? namedChildren(node).map((s) => literalString(s) ?? '').join('') : (literalString(node) ?? ''), fromId, node);
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, cls);
    }
  }

  private call(call: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const fn = call.childForFieldName('function');
    const argList = call.childForFieldName('arguments');
    const list = argList ? namedChildren(argList) : [];
    if (!fn) return;
    if (!this.ctx.isTest && this.route(call, fn, list, fromId, scope, cls)) return;
    let ref: Ref | undefined;
    let at: SyntaxNode = fn;
    if (fn.type === 'identifier') {
      if (scope.has(fn.text)) ref = undefined;
      else if (cls?.members.has(fn.text)) ref = { head: { type: 'this' }, path: [fn.text] };
      else ref = { head: { type: 'name', name: fn.text }, path: [] };
    } else if (fn.type === 'qualified_identifier') {
      ref = this.qualifiedRef(fn.text);
    } else if (fn.type === 'field_expression') {
      at = fn.childForFieldName('field') ?? fn;
      const base = this.receiver(fn, scope, cls);
      if (base) ref = base;
      const inner = fn.childForFieldName('argument');
      if (inner && inner.type !== 'identifier' && inner.type !== 'this' && inner.type !== 'field_expression') this.visit(inner, fromId, scope, cls);
    } else if (fn.type === 'template_function') {
      const n = fn.childForFieldName('name');
      ref = n ? this.qualifiedRef(n.text) : undefined;
    } else this.visit(fn, fromId, scope, cls);
    if (ref && ref.head.type !== 'local' && ref.head.type !== 'global') this.ctx.addRef(fromId, ref, 'call', at);
    for (const a of list) {
      if (a.type === 'identifier' && !scope.has(a.text) && !cls?.fields.has(a.text)) {
        this.ctx.addRef(fromId, { head: { type: 'name', name: a.text }, path: [] }, 'callback', a);
      } else this.visit(a, fromId, scope, cls);
    }
  }

  /** cpp-httplib `svr.Get("/x", handler)`; Crow `CROW_ROUTE(app, "/x")(h)`, `.methods("POST"_method, crow::HTTPMethod::Get)`. */
  private route(call: SyntaxNode, fn: SyntaxNode, list: SyntaxNode[], fromId: string, scope: Scope, cls: ClassCtx | undefined): boolean {
    let verbs: string[] = [];
    let path: string | undefined;
    let handler: SyntaxNode | undefined;
    let at = call;
    const crowPath = (node: SyntaxNode | null | undefined): string | undefined => {
      if (node?.type !== 'call_expression' || !CROW_ROUTE.test(node.childForFieldName('function')?.text ?? '')) return undefined;
      const inner = node.childForFieldName('arguments');
      return literalString(inner ? namedChildren(inner)[1] : undefined);
    };
    if (fn.type === 'field_expression') {
      const verb = HTTPLIB_VERBS[fn.childForFieldName('field')?.text ?? ''];
      if (verb) verbs = [verb];
      path = literalString(list[0]);
      handler = list[1];
    } else if ((path = crowPath(fn)) !== undefined) {
      verbs = ['ANY'];
      handler = list[0];
      at = fn;
    } else if (fn.type === 'call_expression') {
      // CROW_ROUTE(app, "/x").methods(...)(handler)
      const f2 = fn.childForFieldName('function');
      const crow = f2?.type === 'field_expression' && f2.childForFieldName('field')?.text === 'methods' ? f2.childForFieldName('argument') : undefined;
      path = crowPath(crow);
      if (path !== undefined && crow) {
        const methodArgs = fn.childForFieldName('arguments')?.text ?? '';
        verbs = [...methodArgs.matchAll(/"(\w+)"_method|HTTPMethod::(\w+)/g)].map((m) => (m[1] ?? m[2] ?? '').toUpperCase());
        if (verbs.length === 0) verbs = ['ANY'];
        handler = list[0];
        at = crow;
      }
    }
    if (verbs.length === 0 || path === undefined || !path.startsWith('/') || !handler) return false;
    for (const verb of verbs) {
      const qualifiedName = `${verb} ${joinRoutePath(path)}`;
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: at, parentId: fromId });
      if (handler.type === 'identifier' || handler.type === 'qualified_identifier') {
        const ref = this.qualifiedRef(handler.text);
        if (ref) this.ctx.addRef(routeId, ref, 'handler', handler);
      } else this.visit(handler, routeId, scope, cls);
    }
    return true;
  }
}

export const cppAdapter: LanguageAdapter = {
  id: 'cpp',
  extensions: ['.c', '.h', '.cc', '.cpp', '.cxx', '.c++', '.hpp', '.hh', '.hxx', '.h++', '.ipp', '.inl'],
  grammarFor: () => 'tree-sitter-cpp.wasm',
  extract(root, ctx) {
    new CppWalker(ctx, root).run();
  },
};
