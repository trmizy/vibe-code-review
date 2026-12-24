import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CodeNode } from '../src/node.js';
import { FIXTURES, indexer } from './helpers.js';

interface ExpectedNode {
  kind: string;
  file: string;
  qualifiedName: string;
  startLine: number;
  endLine: number;
  doc?: string;
  isTest?: boolean;
}

interface Expected {
  files: string[];
  skipped: { path: string; reason: string }[];
  parseErrors: string[];
  nodes: ExpectedNode[];
  edges: { kind: string; from: string; to: string; confidence: string; line: number }[];
}

function toExpectedShape(n: CodeNode): ExpectedNode {
  return {
    kind: n.kind,
    file: n.file,
    qualifiedName: n.qualifiedName,
    startLine: n.startLine,
    endLine: n.endLine,
    ...(n.doc !== undefined ? { doc: n.doc } : {}),
    ...(n.isTest ? { isTest: true } : {}),
  };
}

const key = (n: { kind: string; file: string; qualifiedName: string }) => `${n.kind}:${n.file}#${n.qualifiedName}`;

for (const fixture of ['ts-shop', 'py-shop']) {
  describe(`fixture ${fixture}`, async () => {
    const root = join(FIXTURES, fixture);
    const expected = JSON.parse(readFileSync(join(root, 'expected.json'), 'utf8')) as Expected;
    const index = await indexer().indexRepo(root);
    const symbols = index.nodes.filter((n) => !['file', 'folder'].includes(n.kind));

    it('quét đúng danh sách file', () => {
      expect([...index.files].sort()).toEqual([...expected.files].sort());
    });

    it('báo đúng file bị bỏ qua', () => {
      expect(index.skipped).toEqual(expected.skipped);
    });

    it('báo file lỗi cú pháp và vẫn quét tiếp', () => {
      expect(index.problems.map((p) => p.file).sort()).toEqual([...expected.parseErrors].sort());
      expect(index.problems.every((p) => p.kind === 'syntax')).toBe(true);
    });

    it('khớp node với đáp án', () => {
      const errorFiles = new Set(expected.parseErrors);
      const actual = new Map(symbols.map((n) => [key(n), toExpectedShape(n)]));
      // Mọi node trong đáp án phải có và khớp từng trường.
      for (const exp of expected.nodes) {
        expect(actual.get(key(exp)), key(exp)).toEqual(exp);
      }
      // Không có node thừa, trừ trong file lỗi cú pháp.
      const expectedKeys = new Set(expected.nodes.map(key));
      const extra = symbols.filter((n) => !expectedKeys.has(key(n)) && !errorFiles.has(n.file)).map(key);
      expect(extra).toEqual([]);
    });

    it('khớp cạnh với đáp án (kể cả confidence và dòng bằng chứng)', () => {
      const fmt = (e: { kind: string; from: string; to: string; confidence: string; line: number }) =>
        `${e.kind} ${e.from} -> ${e.to} [${e.confidence} @${e.line}]`;
      const actual = index.edges.map((e) => fmt({ ...e, line: e.evidence.line })).sort();
      const exp = expected.edges.map(fmt).sort();
      expect(actual).toEqual(exp);
    });

    it('mọi cạnh trỏ tới node có thật và có bằng chứng trong file nguồn', () => {
      const byId = new Map(index.nodes.map((n) => [n.id, n]));
      for (const e of index.edges) {
        expect(byId.has(e.from), e.from).toBe(true);
        expect(byId.has(e.to), e.to).toBe(true);
        expect(e.evidence.line).toBeGreaterThan(0);
      }
    });

    it('mọi node có cha tồn tại', () => {
      const ids = new Set(index.nodes.map((n) => n.id));
      for (const n of index.nodes) if (n.parentId) expect(ids.has(n.parentId), `${n.id} -> ${n.parentId}`).toBe(true);
      expect(ids.size).toBe(index.nodes.length);
    });
  });
}
