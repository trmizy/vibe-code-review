/** Entry chỉ dùng trong Node (extension host, CLI, test): có đọc file và chạy WASM. */
export * from './index.js';
export { Indexer, DEFAULT_ADAPTERS, buildIndex, serializeState, deserializeState } from './indexer.js';
export type { FileIndex, IndexerOptions, ParseProblem, RepoIndex, RepoState } from './indexer.js';
export { scanRepo, looksMinified, DEFAULT_MAX_FILE_SIZE } from './scan/scanner.js';
export type { ScanOptions, ScanResult, ScannedFile, SkippedEntry, SkipReason } from './scan/scanner.js';
export type { LanguageAdapter } from './parse/adapter.js';
export { ExtractContext } from './parse/adapter.js';
export type { FileFacts, Ref, RefFact, RefHead, RefRole } from './parse/facts.js';
export { typescriptAdapter } from './parse/typescript.js';
export { pythonAdapter } from './parse/python.js';
export { sqlAdapter, prismaAdapter, sqlTablesInString, parseSqlSchema, parsePrismaSchema } from './parse/sql.js';
export { isTestFile } from './parse/text.js';
export { defaultWasmDir } from './parse/treeSitter.js';
export { resolveRepo, COMMON_NAMES } from './resolve/resolver.js';
export type { FileUnit, ResolveOptions, ResolveResult } from './resolve/resolver.js';
export { TsModuleResolver, PyModuleResolver, parseJsonc } from './resolve/modules.js';
export type { TsPathConfig } from './resolve/modules.js';
