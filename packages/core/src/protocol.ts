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
  | { type: 'init'; workspaceName: string | null }
  | { type: 'status'; state: 'scanning' | 'ready' | 'error'; text: string }
  | { type: 'graph'; nodes: CodeNode[]; edges: CodeEdge[]; stats: GraphStats }
  /** Chọn và bay tới một node (lệnh "Hiện trên bản đồ"). */
  | { type: 'reveal'; id: string };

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
      return name === null || typeof name === 'string';
    }
    case 'status':
      return ['scanning', 'ready', 'error'].includes(value['state'] as string) && typeof value['text'] === 'string';
    case 'graph':
      return Array.isArray(value['nodes']) && Array.isArray(value['edges']) && isObject(value['stats']);
    case 'reveal':
      return typeof value['id'] === 'string';
    default:
      return false;
  }
}
