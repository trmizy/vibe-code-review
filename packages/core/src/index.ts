/** Entry an toàn cho trình duyệt (webview): chỉ kiểu dữ liệu và hàm thuần. */
export type { GraphStats, ToExtensionMessage, ToWebviewMessage } from './protocol.js';
export { isToExtensionMessage, isToWebviewMessage } from './protocol.js';
export type { CodeEdge, CodeNode, Confidence, EdgeKind, NodeKind } from './model.js';
export { fileId, folderId, symbolId } from './model.js';
export { CodeGraph } from './graph.js';
export type { ImpactItem, ImpactOptions, Neighbor } from './graph.js';
export { computeLayout, ROOT_ID, TABLES_ID } from './layout.js';
export type { LayoutOptions, LayoutRect, MapLayout } from './layout.js';
export { syntheticGraph } from './synthetic.js';
export { prefixGraph, nodeAt } from './workspace.js';
