/**
 * Route Django: `urlpatterns` với `path` / `re_path` / `url`, `include(...)`, `i18n_patterns(...)`, danh sách lồng nhau,
 * và router của Django REST Framework (`router.register('orders', OrderViewSet)`).
 * View dạng hàm, dạng class (`View.as_view()`) và ViewSet đều thành handler của route.
 * `include('app.urls')` thành MountFact: bước nối ghép tiền tố vào route của module đó.
 */
import { namedChildren, startLineOf, stringLiteralValue, type ExtractContext } from './adapter.js';
import type { Ref } from './facts.js';
import { joinRoutePath } from './routePath.js';
import type { SyntaxNode } from './treeSitter.js';

const PATH_FUNCS = new Set(['path', 're_path', 'url']);
const ROUTER_CLASS = /(?:^|\.)(?:Default|Simple|Extended(?:Default|Simple)?|Nested(?:Default|Simple)?|Bulk)?Router$/;

/** `orders/<int:pk>/` -> `orders/:pk/`; regex `^legacy/(?P<id>\d+)/$` -> `legacy/:id/`. */
export function djangoPath(raw: string, isRegex: boolean): string {
  if (!isRegex) return raw.replace(/<(?:[^:>]+:)?(\w+)>/g, ':$1');
  return raw
    .replace(/^\^/, '')
    .replace(/\$$/, '')
    .replace(/\(\?P<(\w+)>[^)]*\)/g, ':$1')
    .replace(/\\(.)/g, '$1');
}

function calleeName(call: SyntaxNode): string | undefined {
  const fn = call.childForFieldName('function');
  if (!fn) return undefined;
  if (fn.type === 'identifier') return fn.text;
  if (fn.type === 'attribute') return fn.childForFieldName('attribute')?.text;
  return undefined;
}

function args(call: SyntaxNode): SyntaxNode[] {
  const a = call.childForFieldName('arguments');
  return a ? namedChildren(a).filter((x) => x.type !== 'keyword_argument' && x.type !== 'comment') : [];
}

/** `views.order_list` / `order_list` -> Ref; `views.X.as_view()` -> Ref tới class X. */
function viewRef(node: SyntaxNode | undefined): Ref | undefined {
  let n = node;
  if (n?.type === 'call') {
    const fn = n.childForFieldName('function');
    if (fn?.type === 'attribute' && fn.childForFieldName('attribute')?.text === 'as_view') n = fn.childForFieldName('object') ?? undefined;
    else return undefined;
  }
  if (!n) return undefined;
  if (n.type === 'identifier') return { head: { type: 'name', name: n.text }, path: [] };
  if (n.type === 'attribute') {
    const parts = n.text.replace(/\s+/g, '').split('.');
    const [head, ...path] = parts;
    if (!head || parts.some((p) => !/^[A-Za-z_]\w*$/.test(p))) return undefined;
    return { head: { type: 'name', name: head }, path };
  }
  return undefined;
}

export function extractDjangoRoutes(root: SyntaxNode, ctx: ExtractContext): void {
  if (ctx.isTest || !root.text.includes('urlpatterns')) return;

  // Danh sách cấp module (urlpatterns, api_patterns...) và router DRF.
  const lists = new Map<string, SyntaxNode[]>();
  const routers = new Map<string, { prefix: string; view: SyntaxNode; at: SyntaxNode }[]>();
  const urlpatterns: { value: SyntaxNode }[] = [];
  for (const stmt of namedChildren(root)) {
    const expr = stmt.type === 'expression_statement' ? stmt.namedChild(0) : null;
    if (!expr) continue;
    if (expr.type === 'assignment' || expr.type === 'augmented_assignment') {
      const left = expr.childForFieldName('left')?.text;
      const right = expr.childForFieldName('right');
      if (!left || !right) continue;
      if (right.type === 'call' && ROUTER_CLASS.test(right.childForFieldName('function')?.text ?? '')) {
        routers.set(left, []);
        continue;
      }
      if (left === 'urlpatterns') urlpatterns.push({ value: right });
      else if (right.type === 'list') lists.set(left, [...(lists.get(left) ?? []), right]);
    } else if (expr.type === 'call') {
      // router.register(r'orders', OrderViewSet, basename='order')
      const fn = expr.childForFieldName('function');
      if (fn?.type !== 'attribute' || fn.childForFieldName('attribute')?.text !== 'register') continue;
      const owner = fn.childForFieldName('object')?.text ?? '';
      const [prefixNode, view] = args(expr);
      const prefix = stringLiteralValue(prefixNode);
      const list = routers.get(owner);
      if (list && prefix !== undefined && view) list.push({ prefix, view, at: expr });
    }
  }
  if (urlpatterns.length === 0 && routers.size === 0) return;

  const usedRouters = new Set<string>();
  const seenLists = new Set<string>();

  const addRoute = (path: string, view: SyntaxNode | undefined, at: SyntaxNode) => {
    const ref = viewRef(view);
    if (!ref) return;
    const qualifiedName = `ANY ${path}`;
    const id = ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: at, parentId: ctx.fileNodeId });
    ctx.addRef(id, ref, 'handler', at);
  };

  const routerRoutes = (name: string, prefix: string) => {
    usedRouters.add(name);
    for (const r of routers.get(name) ?? []) {
      addRoute(joinRoutePath(prefix, djangoPath(r.prefix, false)), r.view, r.at);
      addRoute(joinRoutePath(prefix, djangoPath(r.prefix, false), ':pk'), r.view, r.at);
    }
  };

  /** Một biểu thức có thể chứa route: list, `a + b`, `i18n_patterns(...)`, `router.urls`, tên list cấp module. */
  const walk = (node: SyntaxNode | null | undefined, prefix: string): void => {
    if (!node) return;
    switch (node.type) {
      case 'list':
      case 'tuple':
        for (const el of namedChildren(node)) walk(el, prefix);
        return;
      case 'binary_operator':
        walk(node.childForFieldName('left'), prefix);
        walk(node.childForFieldName('right'), prefix);
        return;
      case 'attribute':
        if (node.childForFieldName('attribute')?.text === 'urls') {
          const owner = node.childForFieldName('object')?.text ?? '';
          if (routers.has(owner)) routerRoutes(owner, prefix);
        }
        return;
      case 'identifier': {
        if (seenLists.has(node.text)) return;
        seenLists.add(node.text);
        for (const l of lists.get(node.text) ?? []) walk(l, prefix);
        return;
      }
      case 'call':
        break;
      default:
        return;
    }
    const name = calleeName(node);
    if (name === 'i18n_patterns') {
      for (const a of args(node)) walk(a, prefix);
      return;
    }
    if (!name || !PATH_FUNCS.has(name)) return;
    const [routeNode, target] = args(node);
    const raw = stringLiteralValue(routeNode);
    if (raw === undefined) return;
    const full = joinRoutePath(prefix, djangoPath(raw, name !== 'path'));
    if (target?.type === 'call' && calleeName(target) === 'include') {
      const [inc] = args(target);
      const first = inc && (inc.type === 'tuple' || inc.type === 'list') ? namedChildren(inc)[0] : inc;
      const module = stringLiteralValue(first);
      if (module !== undefined) ctx.facts.mounts.push({ prefix: full, source: module, line: startLineOf(node) });
      else walk(first, full);
      return;
    }
    addRoute(full, target, node);
  };

  for (const u of urlpatterns) walk(u.value, '');
  // Router không được nhắc trong urlpatterns (hay gắn bằng cách khác): vẫn liệt kê route, không tiền tố.
  for (const name of routers.keys()) if (!usedRouters.has(name)) routerRoutes(name, '');
}
