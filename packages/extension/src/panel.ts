import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { getLang, isDictionary, isToExtensionMessage, L, type ToWebviewMessage } from '@codemap/core';
import { applyLanguage } from './language';
import { reportError } from './errorReports';
import { Extractor } from './extractor';
import type { WorkspaceIndex } from './workspaceIndex';

/** Một panel bản đồ duy nhất; gọi lại lệnh thì đưa panel cũ lên trước. */
export class MapPanel {
  private static current: MapPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private ready = false;
  private pendingReveal: string | undefined;
  private pendingFocusSearch = false;
  private pendingExtract: string | undefined;
  private pendingChanges = false;
  private readonly extractor: Extractor;

  static show(extensionUri: vscode.Uri, index: WorkspaceIndex): MapPanel {
    index.ensureStarted();
    if (MapPanel.current) {
      MapPanel.current.panel.reveal();
      return MapPanel.current;
    }
    const panel = vscode.window.createWebviewPanel('codemap.map', 'CodeMap', vscode.ViewColumn.One, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist')],
    });
    MapPanel.current = new MapPanel(panel, extensionUri, index);
    return MapPanel.current;
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly index: WorkspaceIndex,
  ) {
    panel.webview.html = buildHtml(panel.webview, extensionUri);
    this.extractor = new Extractor(index);

    panel.webview.onDidReceiveMessage((message: unknown) => this.onMessage(message), undefined, this.disposables);
    index.onDidChange(() => this.sendGraph(), undefined, this.disposables);
    index.onDidChangeStatus((s) => this.ready && this.post({ type: 'status', state: s.state, text: s.text }), undefined, this.disposables);
    vscode.workspace.onDidChangeWorkspaceFolders(() => this.sendInit(), undefined, this.disposables);
    vscode.workspace.onDidChangeConfiguration(
      (e) => {
        if (e.affectsConfiguration('codemap.dictionary')) this.sendInit();
        if (e.affectsConfiguration('codemap.language')) {
          // Đổi ngôn ngữ: nạp lại webview, nó gửi "ready" và nhận lại dữ liệu.
          applyLanguage();
          this.ready = false;
          this.panel.webview.html = buildHtml(this.panel.webview, this.extensionUri);
        }
      },
      undefined,
      this.disposables,
    );
    panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
  }

  /** Đưa con trỏ vào ô tìm (lệnh "CodeMap: Tìm"). */
  focusSearch(): void {
    if (this.ready) this.post({ type: 'focusSearch' });
    else this.pendingFocusSearch = true;
  }

  /** Mở màn hình "Vừa sửa" và tính lại. */
  showChanges(): void {
    if (this.ready) {
      this.post({ type: 'showChanges' });
      this.sendChanges().catch((err: unknown) => reportError(err, 'changes'));
    } else this.pendingChanges = true;
  }

  private async sendChanges(): Promise<void> {
    // Chờ lần quét đầu nếu cần.
    if (!this.index.graph) await new Promise<void>((done) => { const sub = this.index.onDidChange(() => { sub.dispose(); done(); }); });
    const report = await this.index.changes();
    this.post({ type: 'changes', report });
  }

  /** Mở hộp trích xuất cho một node (lệnh "CodeMap: Trích xuất"). */
  openExtract(id: string): void {
    if (this.ready) this.post({ type: 'openExtract', id });
    else this.pendingExtract = id;
  }

  /** Bay tới một node; nếu webview chưa sẵn sàng thì để dành. */
  reveal(id: string): void {
    if (this.ready) this.post({ type: 'reveal', id });
    else this.pendingReveal = id;
  }

  private onMessage(message: unknown): void {
    if (!isToExtensionMessage(message)) return;
    switch (message.type) {
      case 'ready':
        this.ready = true;
        this.sendInit();
        if (this.index.graph) this.sendGraph();
        else this.post({ type: 'status', state: 'scanning', text: L('Đang quét workspace…', 'Scanning the workspace…') });
        if (this.pendingReveal) {
          this.post({ type: 'reveal', id: this.pendingReveal });
          this.pendingReveal = undefined;
        }
        if (this.pendingFocusSearch) {
          this.post({ type: 'focusSearch' });
          this.pendingFocusSearch = false;
        }
        if (this.pendingChanges) {
          this.pendingChanges = false;
          this.post({ type: 'showChanges' });
          this.sendChanges().catch((err: unknown) => reportError(err, 'changes'));
        }
        if (this.pendingExtract) {
          this.post({ type: 'openExtract', id: this.pendingExtract });
          this.pendingExtract = undefined;
        }
        break;
      case 'open':
        void this.open(message.id);
        break;
      case 'refresh':
        void this.index.rescanAll(true);
        break;
      case 'changes':
        this.sendChanges().catch((err: unknown) => reportError(err, 'changes'));
        break;
      case 'openAt':
        void this.openAt(message.file, message.line);
        break;
      case 'clientError':
        reportError({ name: message.name, message: message.message, stack: message.stack }, 'webview');
        break;
      case 'extractRoute': {
        const { requestId } = message;
        this.extractor.run(message.from, message.options, message.action, message.to).then(
          (reply) => {
            if (reply.preview) this.post({ type: 'extractPreview', requestId, ...reply.preview });
            if (reply.done) this.post({ type: 'extractDone', requestId, ...reply.done });
          },
          (err: unknown) => {
            this.post({ type: 'extractDone', requestId, ok: false, text: `${L('Lỗi', 'Error')}: ${err instanceof Error ? err.message : String(err)}` });
            reportError(err, 'extract');
          },
        );
        break;
      }
      case 'extract': {
        const { requestId } = message;
        this.extractor.run(message.id, message.options, message.action).then(
          (reply) => {
            if (reply.preview) this.post({ type: 'extractPreview', requestId, ...reply.preview });
            if (reply.done) this.post({ type: 'extractDone', requestId, ...reply.done });
          },
          (err: unknown) => {
            this.post({ type: 'extractDone', requestId, ok: false, text: `${L('Lỗi', 'Error')}: ${err instanceof Error ? err.message : String(err)}` });
            reportError(err, 'extract');
          },
        );
        break;
      }
    }
  }

  private async open(id: string): Promise<void> {
    const node = this.index.graph?.nodes.find((n) => n.id === id);
    if (!node || node.kind === 'folder') return;
    const uri = this.index.uriFor(node.file);
    if (!uri) return;
    const line = Math.max(0, node.startLine - 1);
    const range = new vscode.Range(line, 0, line, 0);
    try {
      await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, selection: range, preserveFocus: false });
    } catch (err) {
      void vscode.window.showWarningMessage(`CodeMap: ${L('không mở được', 'could not open')} ${node.file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async openAt(file: string, line: number): Promise<void> {
    const uri = this.index.uriFor(file);
    // Chỉ mở file nằm trong workspace (đường dẫn do webview gửi, không tin tuyệt đối).
    if (!uri || file.split('/').includes('..')) return;
    const range = new vscode.Range(line - 1, 0, line - 1, 0);
    try {
      await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, selection: range });
    } catch (err) {
      void vscode.window.showWarningMessage(`CodeMap: ${L('không mở được', 'could not open')} ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private sendInit(): void {
    if (!this.ready) return;
    const raw = vscode.workspace.getConfiguration('codemap').get<unknown>('dictionary');
    const dictionary = isDictionary(raw) ? raw : undefined;
    if (raw !== undefined && !dictionary && Object.keys(raw as object).length > 0) {
      void vscode.window.showWarningMessage(
        L('CodeMap: setting codemap.dictionary phải có dạng { "cụm từ": ["english", ...] }.', 'CodeMap: the codemap.dictionary setting must look like { "cụm từ": ["english", ...] }.'),
      );
    }
    this.post({ type: 'init', workspaceName: vscode.workspace.name ?? null, ...(dictionary ? { dictionary } : {}) });
  }

  private sendGraph(): void {
    const graph = this.index.graph;
    if (!this.ready || !graph) return;
    this.post({ type: 'graph', nodes: graph.nodes, edges: graph.edges, stats: graph.stats, terms: graph.terms });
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
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview.css'));
  // Không cho tải gì từ mạng: chỉ script có nonce và tài nguyên của chính extension.
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource}`,
    `img-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="${getLang()}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CodeMap</title>
  <link rel="stylesheet" href="${styleUri.toString()}">
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
}
