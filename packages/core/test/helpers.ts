import { fileURLToPath } from 'node:url';
import { Indexer } from '../src/node.js';

export const FIXTURES = fileURLToPath(new URL('../../../fixtures/', import.meta.url));

let shared: Indexer | undefined;
export function indexer(): Indexer {
  shared ??= new Indexer();
  return shared;
}

/** Parse một đoạn code và trả về danh sách gọn để so sánh. */
export async function symbols(path: string, code: string) {
  const result = await indexer().indexFile(path, code);
  return {
    ...result,
    symbols: result.nodes
      .filter((n) => n.kind !== 'file' && n.kind !== 'folder')
      .map((n) => ({ kind: n.kind, qn: n.qualifiedName, lines: [n.startLine, n.endLine] as [number, number], ...(n.doc ? { doc: n.doc } : {}) })),
  };
}
