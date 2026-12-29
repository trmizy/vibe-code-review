import * as vscode from 'vscode';
import { L, nodeAt, type CodeNode } from '@codemap/core';
import { guarded, initErrorReports } from './errorReports';
import { applyLanguage } from './language';
import { MapPanel } from './panel';
import { WorkspaceIndex } from './workspaceIndex';

export function activate(context: vscode.ExtensionContext): void {
  applyLanguage();
  initErrorReports(context);
  const index = new WorkspaceIndex(context);

  /** Node tại con trỏ (hoặc file được chọn trong Explorer); chờ lần quét đầu nếu cần. */
  async function nodeAtCursor(uri?: vscode.Uri): Promise<CodeNode | undefined> {
    const editor = vscode.window.activeTextEditor;
    const target = uri ?? editor?.document.uri;
    if (!target) return undefined;
    const file = index.mapPath(target);
    if (!file) {
      void vscode.window.showInformationMessage(L('CodeMap: file này không nằm trong workspace.', 'CodeMap: this file is not in the workspace.'));
      return undefined;
    }
    const line = editor && editor.document.uri.toString() === target.toString() ? editor.selection.active.line + 1 : 1;
    if (!index.graph) {
      await new Promise<void>((done) => {
        const sub = index.onDidChange(() => {
          sub.dispose();
          done();
        });
      });
    }
    const hit = index.graph ? nodeAt(index.graph.nodes, file, line) : undefined;
    if (!hit) void vscode.window.showInformationMessage(L('CodeMap: file này không có trên bản đồ (bị bỏ qua hoặc không hỗ trợ).', 'CodeMap: this file is not on the map (ignored or not supported).'));
    return hit;
  }

  context.subscriptions.push(
    index,
    vscode.commands.registerCommand('codemap.openMap', guarded('codemap.openMap', () => {
      MapPanel.show(context.extensionUri, index);
    })),
    vscode.commands.registerCommand('codemap.search', guarded('codemap.search', () => {
      MapPanel.show(context.extensionUri, index).focusSearch();
    })),
    vscode.commands.registerCommand('codemap.changes', guarded('codemap.changes', () => {
      MapPanel.show(context.extensionUri, index).showChanges();
    })),
    vscode.commands.registerCommand('codemap.revealInMap', guarded('codemap.revealInMap', async (uri?: vscode.Uri) => {
      const panel = MapPanel.show(context.extensionUri, index);
      const hit = await nodeAtCursor(uri);
      if (hit) panel.reveal(hit.id);
    })),
    vscode.commands.registerCommand('codemap.extract', guarded('codemap.extract', async (uri?: vscode.Uri) => {
      const panel = MapPanel.show(context.extensionUri, index);
      const hit = await nodeAtCursor(uri);
      if (hit) {
        panel.reveal(hit.id);
        panel.openExtract(hit.id);
      }
    })),
  );
}

export function deactivate(): void {
  // Tài nguyên được dọn qua context.subscriptions.
}
