import type { CodeEdge, CodeNode } from './model.js';

/** Đồ thị giả để đo hiệu năng bản đồ và tìm kiếm. Tất định theo seed. */
export function syntheticGraph(functionCount: number, seed = 1): { nodes: CodeNode[]; edges: CodeEdge[] } {
  let s = seed >>> 0 || 1;
  const rand = (): number => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
  const words = ['order', 'user', 'cart', 'payment', 'invoice', 'product', 'auth', 'report', 'mail', 'search', 'refund', 'stock'];
  const verbs = ['get', 'create', 'update', 'remove', 'list', 'find', 'validate', 'format', 'sync', 'build', 'send', 'compute'];
  const nodes: CodeNode[] = [];
  const edges: CodeEdge[] = [];
  const functions: CodeNode[] = [];
  const perFile = 12;
  const fileCount = Math.ceil(functionCount / perFile);
  const folders = new Set<string>();
  for (let f = 0; f < fileCount; f++) {
    const area = words[f % words.length] ?? 'misc';
    const layer = ['services', 'controllers', 'repositories', 'utils'][Math.floor(f / words.length) % 4] ?? 'lib';
    const dir = `src/${layer}/${area}${Math.floor(f / (words.length * 4))}`;
    for (let d = dir; d !== 'src' && d.includes('/'); d = d.slice(0, d.lastIndexOf('/'))) folders.add(d);
    folders.add('src');
    const file = `${dir}/${area}${f}.ts`;
    let line = 1;
    const fileNode: CodeNode = { id: `file:${file}`, kind: 'file', name: `${area}${f}.ts`, qualifiedName: file, file, startLine: 1, endLine: 1, parentId: `folder:${dir}`, isTest: false };
    nodes.push(fileNode);
    for (let i = 0; i < perFile && functions.length < functionCount; i++) {
      const len = 3 + Math.floor(rand() * rand() * 120);
      const name = `${verbs[Math.floor(rand() * verbs.length)] ?? 'do'}${(words[Math.floor(rand() * words.length)] ?? 'x').replace(/^./, (c) => c.toUpperCase())}${functions.length}`;
      const isRoute = rand() < 0.04;
      const qn = isRoute ? `GET /api/${area}/${functions.length}` : name;
      const n: CodeNode = {
        id: `${isRoute ? 'route' : 'function'}:${file}#${qn}`,
        kind: isRoute ? 'route' : 'function',
        name: qn,
        qualifiedName: qn,
        file,
        startLine: line,
        endLine: line + len,
        parentId: fileNode.id,
        isTest: false,
      };
      line += len + 2;
      nodes.push(n);
      functions.push(n);
    }
    fileNode.endLine = line;
  }
  for (const dir of folders) {
    const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : undefined;
    nodes.push({ id: `folder:${dir}`, kind: 'folder', name: dir.split('/').pop() ?? dir, qualifiedName: dir, file: dir, startLine: 0, endLine: 0, isTest: false, ...(parent ? { parentId: `folder:${parent}` } : {}) });
  }
  for (let t = 0; t < 20; t++) {
    nodes.push({ id: `table:t${t}`, kind: 'table', name: `table_${t}`, qualifiedName: `table_${t}`, file: 'schema.sql', startLine: t * 5 + 1, endLine: t * 5 + 4, isTest: false });
  }
  for (const fn of functions) {
    const calls = Math.floor(rand() * 4);
    for (let c = 0; c < calls; c++) {
      const to = functions[Math.floor(rand() * functions.length)];
      if (!to || to.id === fn.id) continue;
      edges.push({ from: fn.id, to: to.id, kind: 'calls', confidence: rand() < 0.1 ? 'inferred' : 'certain', evidence: { file: fn.file, line: fn.startLine + 1 } });
    }
  }
  return { nodes, edges };
}
