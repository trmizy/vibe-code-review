/** Mô hình dữ liệu của bản đồ code (xem mục 2 trong CODEMAP_PLAN.md). */

export type NodeKind = 'folder' | 'file' | 'class' | 'function' | 'method' | 'route' | 'table';
export type EdgeKind = 'calls' | 'imports' | 'handles' | 'reads' | 'writes' | 'uses' | 'tests';
export type Confidence = 'certain' | 'inferred';

export interface CodeNode {
  /** Ổn định giữa các lần quét: `${kind}:${file}#${qualifiedName}` (folder/file: `${kind}:${path}`). */
  id: string;
  kind: NodeKind;
  /** Tên ngắn, ví dụ `create`. */
  name: string;
  /**
   * Tên đầy đủ trong file, ví dụ `OrderService.create` hoặc `POST /orders`.
   * Bổ sung so với plan: cần để hiển thị và để so khớp đáp án mà không phải tách id.
   */
  qualifiedName: string;
  /** Đường dẫn tương đối, dùng dấu `/`. */
  file: string;
  /** Tính từ 1. Folder dùng 0. */
  startLine: number;
  endLine: number;
  parentId?: string;
  doc?: string;
  isTest: boolean;
}

export interface CodeEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  confidence: Confidence;
  /** Dòng chứng minh liên kết. */
  evidence: { file: string; line: number };
}

export function symbolId(kind: NodeKind, file: string, qualifiedName: string): string {
  return `${kind}:${file}#${qualifiedName}`;
}

export function fileId(file: string): string {
  return `file:${file}`;
}

export function folderId(dir: string): string {
  return `folder:${dir}`;
}
