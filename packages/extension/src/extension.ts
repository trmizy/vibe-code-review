import * as vscode from 'vscode';
import { nodeAt } from '@codemap/core';
import { MapPanel } from './panel';
import { WorkspaceIndex } from './workspaceIndex';

export function activate(context: vscode.ExtensionContext): void {
  const index = new WorkspaceIndex(context);
  context.subscriptions.push(
    index,
    vscode.commands.registerCommand('codemap.openMap', () => {
      MapPanel.show(context.extensionUri, index);
    }),
    vscode.commands.registerCommand('codemap.search', () => {
      MapPanel.show(context.extensionUri, index).focusSearch();
    }),
    vscode.commands.registerCommand('codemap.revealInMap', async (uri?: vscode.Uri) => {
      const editor = vscode.window.activeTextEditor;
      const target = uri ?? editor?.document.uri;
      if (!target) return;
      const panel = MapPanel.show(context.extensionUri, index);
      const file = index.mapPath(target);
      if (!file) {
        void vscode.window.showInformationMessage('CodeMap: file này không nằm trong workspace.');
        return;
      }
      const line = editor && editor.document.uri.toString() === target.toString() ? editor.selection.active.line + 1 : 1;
      const find = () => (index.graph ? nodeAt(index.graph.nodes, file, line) : undefined);
      const hit = find();
      if (hit) {
        panel.reveal(hit.id);
        return;
      }
      if (index.graph) {
        void vscode.window.showInformationMessage('CodeMap: file này không có trên bản đồ (bị bỏ qua hoặc không hỗ trợ).');
        return;
      }
      // Lần đầu mở: chờ quét xong rồi mới tìm.
      const sub = index.onDidChange(() => {
        sub.dispose();
        const later = find();
        if (later) panel.reveal(later.id);
        else void vscode.window.showInformationMessage('CodeMap: file này không có trên bản đồ (bị bỏ qua hoặc không hỗ trợ).');
      });
      context.subscriptions.push(sub);
    }),
  );
}

export function deactivate(): void {
  // Tài nguyên được dọn qua context.subscriptions.
}
