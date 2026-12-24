import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeLayout, ROOT_ID, type LayoutRect } from '../src/layout.js';
import { syntheticGraph } from '../src/synthetic.js';
import { FIXTURES, indexer } from './helpers.js';

function flatten(r: LayoutRect, out: LayoutRect[] = []): LayoutRect[] {
  out.push(r);
  for (const c of r.children) flatten(c, out);
  return out;
}

describe('computeLayout', () => {
  it('ổn định: cùng dữ liệu, thứ tự node khác nhau -> cùng bố cục', async () => {
    const index = await indexer().indexRepo(join(FIXTURES, 'ts-shop'));
    const a = computeLayout(index.nodes);
    const shuffled = [...index.nodes].reverse();
    const b = computeLayout(shuffled);
    expect(flatten(b.root)).toEqual(flatten(a.root));
    expect(b.tables).toEqual(a.tables);
  });

  it('mọi node có ô; ô con nằm trong ô cha; anh em không chồng lên nhau', async () => {
    const index = await indexer().indexRepo(join(FIXTURES, 'py-shop'));
    const layout = computeLayout(index.nodes);
    for (const n of index.nodes) expect(layout.byId.has(n.id), n.id).toBe(true);
    const eps = 1e-6;
    const check = (r: LayoutRect): void => {
      for (const c of r.children) {
        if (r.id !== ROOT_ID) {
          expect(c.x).toBeGreaterThanOrEqual(r.x - eps);
          expect(c.y).toBeGreaterThanOrEqual(r.y - eps);
          expect(c.x + c.w).toBeLessThanOrEqual(r.x + r.w + eps);
          expect(c.y + c.h).toBeLessThanOrEqual(r.y + r.h + eps);
        }
        check(c);
      }
      for (let i = 0; i < r.children.length; i++) {
        for (let j = i + 1; j < r.children.length; j++) {
          const p = r.children[i];
          const q = r.children[j];
          if (!p || !q) continue;
          const overlap = p.x < q.x + q.w - eps && q.x < p.x + p.w - eps && p.y < q.y + q.h - eps && q.y < p.y + p.h - eps;
          expect(overlap, `${p.id} vs ${q.id}`).toBe(false);
        }
      }
    };
    check(layout.root);
    expect(layout.tables?.children.map((c) => c.id).sort()).toEqual(['table:catalog_category', 'table:orders', 'table:products']);
  });

  it('hàm ngắn vẫn có diện tích đáng kể so với hàm dài (nén lũy thừa)', () => {
    const base = { kind: 'function' as const, file: 'a.ts', parentId: 'file:a.ts', isTest: false };
    const layout = computeLayout([
      { id: 'file:a.ts', kind: 'file', name: 'a.ts', qualifiedName: 'a.ts', file: 'a.ts', startLine: 1, endLine: 1001, isTest: false },
      { ...base, id: 'f:short', name: 'short', qualifiedName: 'short', startLine: 1, endLine: 2 },
      { ...base, id: 'f:long', name: 'long', qualifiedName: 'long', startLine: 3, endLine: 1000 },
    ]);
    const s = layout.byId.get('f:short');
    const l = layout.byId.get('f:long');
    if (!s || !l) throw new Error('thiếu ô');
    const ratio = (s.w * s.h) / (l.w * l.h);
    expect(ratio).toBeGreaterThan(1 / 100); // tuyến tính sẽ là 2/998
  });

  it('5.000 hàm: bố cục nhanh', () => {
    const { nodes } = syntheticGraph(5000);
    const start = performance.now();
    const layout = computeLayout(nodes);
    const ms = performance.now() - start;
    console.log(`[layout] 5000 hàm, ${nodes.length} node: ${ms.toFixed(1)} ms`);
    expect(layout.byId.size).toBe(nodes.length + 2); // + gốc và khu bảng DB
    expect(ms).toBeLessThan(1000);
  });
});
