import { describe, expect, it } from 'vitest';
import type { CodeEdge, CodeNode } from '../src/model.js';
import { nodeAt, prefixGraph } from '../src/workspace.js';

const node = (over: Partial<CodeNode> & Pick<CodeNode, 'id' | 'kind' | 'file'>): CodeNode => ({
  name: over.id,
  qualifiedName: over.id,
  startLine: 1,
  endLine: 1,
  isTest: false,
  ...over,
});

const nodes: CodeNode[] = [
  node({ id: 'folder:src', kind: 'folder', file: 'src', qualifiedName: 'src', startLine: 0, endLine: 0 }),
  node({ id: 'file:src/a.ts', kind: 'file', file: 'src/a.ts', qualifiedName: 'src/a.ts', endLine: 40, parentId: 'folder:src' }),
  node({ id: 'class:src/a.ts#Svc', kind: 'class', file: 'src/a.ts', qualifiedName: 'Svc', startLine: 3, endLine: 30, parentId: 'file:src/a.ts' }),
  node({ id: 'method:src/a.ts#Svc.run', kind: 'method', file: 'src/a.ts', qualifiedName: 'Svc.run', startLine: 10, endLine: 20, parentId: 'class:src/a.ts#Svc' }),
  node({ id: 'file:main.ts', kind: 'file', file: 'main.ts', qualifiedName: 'main.ts', endLine: 5 }),
  node({ id: 'table:users', kind: 'table', file: 'schema.sql', qualifiedName: 'users' }),
];
const edges: CodeEdge[] = [
  { from: 'file:main.ts', to: 'method:src/a.ts#Svc.run', kind: 'calls', confidence: 'certain', evidence: { file: 'main.ts', line: 2 } },
];

describe('nodeAt', () => {
  it('trả về node trong cùng chứa dòng', () => {
    expect(nodeAt(nodes, 'src/a.ts', 15)?.id).toBe('method:src/a.ts#Svc.run');
    expect(nodeAt(nodes, 'src/a.ts', 5)?.id).toBe('class:src/a.ts#Svc');
  });
  it('ngoài mọi hàm thì trả về file, file lạ thì undefined', () => {
    expect(nodeAt(nodes, 'src/a.ts', 35)?.id).toBe('file:src/a.ts');
    expect(nodeAt(nodes, 'khong-co.ts', 1)).toBeUndefined();
  });
});

describe('prefixGraph', () => {
  const out = prefixGraph('api', nodes, edges);
  it('thêm folder gốc và tiền tố cho id, file, parent', () => {
    const ids = out.nodes.map((n) => n.id);
    expect(ids).toContain('folder:api');
    expect(ids).toContain('method:api/src/a.ts#Svc.run');
    const main = out.nodes.find((n) => n.id === 'file:api/main.ts');
    expect(main?.parentId).toBe('folder:api');
    expect(main?.file).toBe('api/main.ts');
    expect(out.nodes.find((n) => n.id === 'folder:api/src')?.parentId).toBe('folder:api');
    expect(out.nodes.find((n) => n.id === 'method:api/src/a.ts#Svc.run')?.qualifiedName).toBe('Svc.run');
  });
  it('bảng không bị gắn vào folder gốc', () => {
    const t = out.nodes.find((n) => n.id === 'table:api/users');
    expect(t).toBeDefined();
    expect(t?.parentId).toBeUndefined();
  });
  it('cạnh trỏ tới node đã đổi id', () => {
    const ids = new Set(out.nodes.map((n) => n.id));
    for (const e of out.edges) {
      expect(ids.has(e.from)).toBe(true);
      expect(ids.has(e.to)).toBe(true);
    }
    expect(out.edges[0]?.evidence.file).toBe('api/main.ts');
  });
});
