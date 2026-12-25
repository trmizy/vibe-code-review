import * as vscode from 'vscode';
import { langFromLocale, parseLang, setLang } from '@codemap/core';

/** Áp dụng setting codemap.language ("auto" thì theo ngôn ngữ hiển thị của VS Code). */
export function applyLanguage(): void {
  setLang(parseLang(vscode.workspace.getConfiguration('codemap').get('language')) ?? langFromLocale(vscode.env.language));
}
