import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { isToExtensionMessage, type ToWebviewMessage } from '@codemap/core';

/** Một panel bản đồ duy nhất; gọi lại lệnh thì đưa panel cũ lên trước. */
export class MapPanel {
  private static current: MapPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];

  static show(extensionUri: vscode.Uri): void {
    if (MapPanel.current) {
      MapPanel.current.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel('codemap.map', 'CodeMap', vscode.ViewColumn.One, {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist')],
    });
    MapPanel.current = new MapPanel(panel, extensionUri);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
  ) {
    panel.webview.html = buildHtml(panel.webview, extensionUri);

    panel.webview.onDidReceiveMessage(
      (message: unknown) => {
        if (!isToExtensionMessage(message)) return;
        switch (message.type) {
          case 'ready':
            this.sendInit();
            break;
        }
      },
      undefined,
      this.disposables,
    );

    vscode.workspace.onDidChangeWorkspaceFolders(() => this.sendInit(), undefined, this.disposables);
    panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
  }

  private sendInit(): void {
    this.post({ type: 'init', workspaceName: vscode.workspace.name ?? null });
  }

  private post(message: ToWebviewMessage): void {
    void this.panel.webview.postMessage(message);
  }

  private dispose(): void {
    MapPanel.current = undefined;
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}

function buildHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = randomBytes(16).toString('base64');
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview.js'));
  // Không cho tải gì từ mạng: chỉ script có nonce và tài nguyên của chính extension.
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CodeMap</title>
  <style nonce="${nonce}">
    body {
      margin: 0;
      padding: 24px;
      font-family: var(--vscode-font-family);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
    }
    .label { color: var(--vscode-descriptionForeground); margin: 0 0 4px; }
    h1 { margin: 0; font-size: 1.6em; font-weight: 600; }
  </style>
</head>
<body>
  <p class="label">Workspace</p>
  <h1 id="workspace-name">Đang tải…</h1>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
}
