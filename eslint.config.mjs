// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'fixtures/**', 'out/**'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ['**/*.mjs'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly' } },
  },
  {
    // Quy tắc kiến trúc: core là TypeScript thuần, không phụ thuộc VS Code.
    files: ['packages/core/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [{ name: 'vscode', message: 'core không được import vscode (xem AGENTS.md).' }] }],
    },
  },
  {
    // casemap is a separate tool: no VS Code API, and no CodeMap parser code.
    files: ['packages/casemap/**/*.ts', 'packages/casemap-collector/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [
        { name: 'vscode', message: 'casemap is not part of the extension (see AGENTS.md).' },
        { name: '@codemap/core/node', message: 'casemap does not depend on the CodeMap indexer.' },
      ] }],
    },
  },
  {
    // Webview chạy trong sandbox trình duyệt: không dùng vscode, không innerHTML.
    files: ['packages/webview/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [{ name: 'vscode', message: 'webview chạy trong iframe, không có API vscode.' }] }],
      'no-restricted-properties': ['error',
        { property: 'innerHTML', message: 'Dùng textContent (xem AGENTS.md).' },
        { property: 'outerHTML', message: 'Dùng textContent (xem AGENTS.md).' },
      ],
    },
  },
);
