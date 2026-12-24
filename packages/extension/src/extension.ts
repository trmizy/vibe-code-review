import * as vscode from 'vscode';
import { MapPanel } from './panel';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('codemap.openMap', () => {
      MapPanel.show(context.extensionUri);
    }),
  );
}

export function deactivate(): void {
  // Chưa có tài nguyên cần dọn ở giai đoạn 0.
}
