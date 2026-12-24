/** Entry an toàn cho trình duyệt (webview): chỉ kiểu dữ liệu và hàm thuần. */
export type { ToExtensionMessage, ToWebviewMessage } from './protocol.js';
export { isToExtensionMessage, isToWebviewMessage } from './protocol.js';
export type { CodeEdge, CodeNode, Confidence, EdgeKind, NodeKind } from './model.js';
export { fileId, folderId, symbolId } from './model.js';
export { CodeGraph } from './graph.js';
export type { ImpactItem, ImpactOptions, Neighbor } from './graph.js';
