/**
 * Kiểu message dùng chung giữa extension và webview.
 * Mọi message đều có trường `type` để TypeScript thu hẹp kiểu (discriminated union).
 */
import type { ExtractOptions, SecretHit } from './extract.js';
import type { CodeEdge, CodeNode } from './model.js';

export interface GraphStats {
  files: number;
  skipped: number;
  problems: number;
  durationMs: number;
}

/** Extension -> webview. */
export type ToWebviewMessage =
  /** `dictionary`: mục từ điển riêng của người dùng (setting codemap.dictionary). */
  | { type: 'init'; workspaceName: string | null; dictionary?: Record<string, string[]> }
  | { type: 'status'; state: 'scanning' | 'ready' | 'error'; text: string }
  /** `terms`: từ khóa trong thân mỗi symbol để tìm theo nội dung code. */
  | { type: 'graph'; nodes: CodeNode[]; edges: CodeEdge[]; stats: GraphStats; terms?: Record<string, string> }
  /** Chọn và bay tới một node (lệnh "Hiện trên bản đồ"). */
  | { type: 'reveal'; id: string }
  /** Đưa con trỏ vào ô tìm kiếm (lệnh "CodeMap: Tìm"). */
  | { type: 'focusSearch' }
  /** Mở hộp trích xuất cho một node (lệnh "CodeMap: Trích xuất"). */
  | { type: 'openExtract'; id: string }
  /** Kết quả xem trước của hộp trích xuất. */
  | ({ type: 'extractPreview'; requestId: number } & ExtractPreview)
  /** Kết quả của Sao chép / Lưu / Mở. */
  | { type: 'extractDone'; requestId: number; ok: boolean; text: string }
  /** Kết quả "Vừa sửa" (so với HEAD). */
  | { type: 'changes'; report: ChangesPayload }
  /** Mở màn hình "Vừa sửa" (lệnh "CodeMap: Vừa sửa"). */
  | { type: 'showChanges' };

/** Bản rút gọn của báo cáo thay đổi gửi cho webview (id đã có tiền tố thư mục gốc nếu cần). */
export interface ChangesPayload {
  status: 'ok' | 'not-git' | 'git-missing' | 'error';
  message?: string;
  noCommits: boolean;
  files: { path: string; status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked'; oldPath?: string }[];
  changed: { id: string; change: 'modified' | 'added' }[];
  deleted: { id: string; kind: string; qualifiedName: string; file: string; line: number; stillCalledBy: { id: string; file: string; line: number }[] }[];
}

export interface ExtractPreview {
  id: string;
  lines: number;
  estimatedTokens: number;
  files: string[];
  secrets: SecretHit[];
  missing: string[];
  truncated: boolean;
  /** Phần đầu của Markdown để xem trước. */
  preview: string;
  previewTruncated: boolean;
}

export type ExtractAction = 'preview' | 'copy' | 'save' | 'open';

/** Webview -> extension. */
export type ToExtensionMessage =
  | { type: 'ready' }
  /** Mở code của node trong editor bên cạnh. */
  | { type: 'open'; id: string }
  | { type: 'refresh' }
  | { type: 'extract'; requestId: number; id: string; options: ExtractOptions; action: ExtractAction }
  /** Trích xuất cả đường đi từ `from` tới `to` (extension tự tìm lại đường). */
  | { type: 'extractRoute'; requestId: number; from: string; to: string; options: ExtractOptions; action: ExtractAction }
  /** Yêu cầu tính "Vừa sửa". */
  | { type: 'changes' }
  /** Mở file (đường dẫn như trên bản đồ) tại một dòng, ví dụ dòng chứng minh liên kết. */
  | { type: 'openAt'; file: string; line: number }
  /** Lỗi JavaScript trong webview; extension chỉ gửi đi khi người dùng đồng ý (codemap.errorReports). */
  | { type: 'clientError'; name: string; message: string; stack: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Kiểm tra message nhận từ webview trước khi tin dùng nó. */
export function isToExtensionMessage(value: unknown): value is ToExtensionMessage {
  if (!isObject(value)) return false;
  switch (value['type']) {
    case 'ready':
    case 'refresh':
    case 'changes':
      return true;
    case 'openAt':
      return typeof value['file'] === 'string' && Number.isInteger(value['line']) && (value['line'] as number) >= 1;
    case 'extractRoute':
      return (
        typeof value['requestId'] === 'number' &&
        typeof value['from'] === 'string' &&
        typeof value['to'] === 'string' &&
        ['preview', 'copy', 'save', 'open'].includes(value['action'] as string) &&
        isExtractOptions(value['options'])
      );
    case 'open':
      return typeof value['id'] === 'string';
    case 'clientError':
      return (
        typeof value['name'] === 'string' && value['name'].length <= 200 &&
        typeof value['message'] === 'string' && value['message'].length <= 4000 &&
        typeof value['stack'] === 'string' && value['stack'].length <= 8000
      );
    case 'extract':
      return (
        typeof value['requestId'] === 'number' &&
        typeof value['id'] === 'string' &&
        ['preview', 'copy', 'save', 'open'].includes(value['action'] as string) &&
        isExtractOptions(value['options'])
      );
    default:
      return false;
  }
}

export function isExtractOptions(value: unknown): value is ExtractOptions {
  return (
    isObject(value) &&
    ['self', 'direct', 'all'].includes(value['scope'] as string) &&
    ['default', 'ai', 'boss'].includes(value['preset'] as string) &&
    typeof value['includeCallers'] === 'boolean' &&
    typeof value['includeSchema'] === 'boolean'
  );
}

/** Kiểm tra message nhận từ extension. */
export function isToWebviewMessage(value: unknown): value is ToWebviewMessage {
  if (!isObject(value)) return false;
  switch (value['type']) {
    case 'init': {
      const name = value['workspaceName'];
      if (name !== null && typeof name !== 'string') return false;
      return value['dictionary'] === undefined || isDictionary(value['dictionary']);
    }
    case 'status':
      return ['scanning', 'ready', 'error'].includes(value['state'] as string) && typeof value['text'] === 'string';
    case 'graph':
      return (
        Array.isArray(value['nodes']) &&
        Array.isArray(value['edges']) &&
        isObject(value['stats']) &&
        (value['terms'] === undefined || (isObject(value['terms']) && !Array.isArray(value['terms'])))
      );
    case 'reveal':
      return typeof value['id'] === 'string';
    case 'focusSearch':
      return true;
    case 'openExtract':
      return typeof value['id'] === 'string';
    case 'extractPreview':
      return typeof value['requestId'] === 'number' && typeof value['preview'] === 'string' && Array.isArray(value['secrets']) && Array.isArray(value['files']);
    case 'extractDone':
      return typeof value['requestId'] === 'number' && typeof value['ok'] === 'boolean' && typeof value['text'] === 'string';
    case 'changes': {
      const r = value['report'];
      return isObject(r) && typeof r['status'] === 'string' && Array.isArray(r['files']) && Array.isArray(r['changed']) && Array.isArray(r['deleted']);
    }
    case 'showChanges':
      return true;
    default:
      return false;
  }
}

/** Từ điển: object, mỗi khóa là mảng chuỗi. */
export function isDictionary(value: unknown): value is Record<string, string[]> {
  if (!isObject(value) || Array.isArray(value)) return false;
  return Object.values(value).every((v) => Array.isArray(v) && v.every((x) => typeof x === 'string'));
}
