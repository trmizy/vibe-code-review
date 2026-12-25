/** Entry an toàn cho trình duyệt (webview): chỉ kiểu dữ liệu và hàm thuần. */
export type { GraphStats, ToExtensionMessage, ToWebviewMessage, ExtractPreview, ExtractAction, ChangesPayload } from './protocol.js';
export { isToExtensionMessage, isToWebviewMessage, isDictionary, isExtractOptions } from './protocol.js';
export type { CodeEdge, CodeNode, Confidence, EdgeKind, NodeKind } from './model.js';
export { fileId, folderId, symbolId } from './model.js';
export { CodeGraph } from './graph.js';
export type { ImpactItem, ImpactOptions, Neighbor } from './graph.js';
export { computeLayout, ROOT_ID, TABLES_ID } from './layout.js';
export type { LayoutOptions, LayoutRect, MapLayout } from './layout.js';
export { syntheticGraph } from './synthetic.js';
export { prefixGraph, prefixId, nodeAt } from './workspace.js';
export { SearchIndex, foldVietnamese, splitWords } from './search/search.js';
export type { SearchResult, SearchFilter, SearchOptions, SearchIndexOptions, MatchKind, Dictionary } from './search/search.js';
export { extract, extractRoute, mergeRanges, sliceLines, fenceFor, estimateTokens, findSecrets, DEFAULT_EXTRACT_OPTIONS } from './extract.js';
export type { ExtractOptions, ExtractScope, ExtractPreset, ExtractContext, ExtractResult, ExtractSection, SecretHit } from './extract.js';
export { impactReport, findRoute, routeNodes, STATIC_LIMITS_NOTE, staticLimitsNote } from './analysis.js';
export { L, plural, setLang, getLang, langFromLocale, parseLang } from './l10n.js';
export type { Lang } from './l10n.js';
export type { ImpactReport, ImpactEntry, ImpactCategory, RouteResult } from './analysis.js';
