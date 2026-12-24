/**
 * Kiểu message dùng chung giữa extension và webview.
 * Mọi message đều có trường `type` để TypeScript thu hẹp kiểu (discriminated union).
 */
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
  | { type: 'focusSearch' };

/** Webview -> extension. */
export type ToExtensionMessage =
  | { type: 'ready' }
  /** Mở code của node trong editor bên cạnh. */
  | { type: 'open'; id: string }
  | { type: 'refresh' };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Kiểm tra message nhận từ webview trước khi tin dùng nó. */
export function isToExtensionMessage(value: unknown): value is ToExtensionMessage {
  if (!isObject(value)) return false;
  switch (value['type']) {
    case 'ready':
    case 'refresh':
      return true;
    case 'open':
      return typeof value['id'] === 'string';
    default:
      return false;
  }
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
    default:
      return false;
  }
}

/** Từ điển: object, mỗi khóa là mảng chuỗi. */
export function isDictionary(value: unknown): value is Record<string, string[]> {
  if (!isObject(value) || Array.isArray(value)) return false;
  return Object.values(value).every((v) => Array.isArray(v) && v.every((x) => typeof x === 'string'));
}
