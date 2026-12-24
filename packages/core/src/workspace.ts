import { folderId, type CodeEdge, type CodeNode } from './model.js';

/**
 * Tiện ích cho workspace nhiều thư mục gốc và cho thao tác "hiện trên bản đồ".
 * Không phụ thuộc Node hay vscode.
 */

/** Thêm tiền tố thư mục gốc vào một id: `function:a.ts#f` -> `function:<root>/a.ts#f`. */
export function prefixId(root: string, id: string): string {
  const colon = id.indexOf(':');
  return colon < 0 ? `${root}/${id}` : `${id.slice(0, colon + 1)}${root}/${id.slice(colon + 1)}`;
}

/** Thêm tiền tố `<root>/` vào mọi đường dẫn và id; node cấp cao nhất được gắn vào folder gốc. */
export function prefixGraph(
  root: string,
  nodes: readonly CodeNode[],
  edges: readonly CodeEdge[],
): { nodes: CodeNode[]; edges: CodeEdge[] } {
  const rootId = folderId(root);
  const mapId = (id: string): string => prefixId(root, id);
  const out: CodeNode[] = [
    { id: rootId, kind: 'folder', name: root, qualifiedName: root, file: root, startLine: 0, endLine: 0, isTest: false },
  ];
  for (const n of nodes) {
    const parentId = n.parentId ? mapId(n.parentId) : n.kind === 'table' ? undefined : rootId;
    const { parentId: _old, ...rest } = n;
    void _old;
    out.push({
      ...rest,
      id: mapId(n.id),
      file: `${root}/${n.file}`,
      qualifiedName: n.kind === 'folder' || n.kind === 'file' ? `${root}/${n.qualifiedName}` : n.qualifiedName,
      ...(parentId ? { parentId } : {}),
    });
  }
  return {
    nodes: out,
    edges: edges.map((e) => ({
      ...e,
      from: mapId(e.from),
      to: mapId(e.to),
      evidence: { file: `${root}/${e.evidence.file}`, line: e.evidence.line },
    })),
  };
}

/** Node nhỏ nhất (trong cùng) chứa dòng `line` của `file`; không có hàm/class thì trả về node file. */
export function nodeAt(nodes: readonly CodeNode[], file: string, line: number): CodeNode | undefined {
  let best: CodeNode | undefined;
  let fileNode: CodeNode | undefined;
  for (const n of nodes) {
    if (n.file !== file) continue;
    if (n.kind === 'file') {
      fileNode = n;
      continue;
    }
    if (n.kind === 'folder' || n.kind === 'table') continue;
    if (line < n.startLine || line > n.endLine) continue;
    const span = n.endLine - n.startLine;
    if (!best || span < best.endLine - best.startLine || (span === best.endLine - best.startLine && n.startLine > best.startLine)) best = n;
  }
  return best ?? fileNode;
}
