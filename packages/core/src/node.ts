/** Entry chỉ dùng trong Node (extension host, CLI, test): có đọc file và chạy WASM. */
export * from './index.js';
export { Indexer, DEFAULT_ADAPTERS } from './indexer.js';
export type { FileIndex, IndexerOptions, ParseProblem, RepoIndex } from './indexer.js';
export { scanRepo, looksMinified, DEFAULT_MAX_FILE_SIZE } from './scan/scanner.js';
export type { ScanOptions, ScanResult, ScannedFile, SkippedEntry, SkipReason } from './scan/scanner.js';
export type { LanguageAdapter } from './parse/adapter.js';
export { ExtractContext } from './parse/adapter.js';
export { typescriptAdapter } from './parse/typescript.js';
export { pythonAdapter } from './parse/python.js';
export { isTestFile } from './parse/text.js';
export { defaultWasmDir } from './parse/treeSitter.js';
