/**
 * Kiểu message dùng chung giữa extension và webview.
 * Mọi message đều có trường `type` để TypeScript thu hẹp kiểu (discriminated union).
 */

/** Extension -> webview. */
export type ToWebviewMessage =
  | { type: 'init'; workspaceName: string | null };

/** Webview -> extension. */
export type ToExtensionMessage =
  | { type: 'ready' };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Kiểm tra message nhận từ webview trước khi tin dùng nó. */
export function isToExtensionMessage(value: unknown): value is ToExtensionMessage {
  if (!isObject(value)) return false;
  switch (value['type']) {
    case 'ready':
      return true;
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
    default:
      return false;
  }
}
