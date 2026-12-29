import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { getLang, L, prefixGraph, prefixId, type ChangesPayload, type CodeEdge, type CodeNode, type GraphStats } from '@codemap/core';
import { reportError } from './errorReports';
import { analyzeChanges, buildIndex, deserializeState, Indexer, serializeState, type RepoState } from '@codemap/core/node';

/**
 * Giữ đồ thị của cả workspace và cập nhật nó khi file thay đổi.
 * Chỉ đọc file của người dùng; cache ghi vào storage riêng của extension, không ghi vào repo.
 */

export interface WorkspaceGraph {
  nodes: CodeNode[];
  edges: CodeEdge[];
  stats: GraphStats;
  terms: Record<string, string>;
}

interface RootEntry {
  folder: vscode.WorkspaceFolder;
  /** Tiền tố đường dẫn khi workspace có nhiều thư mục gốc; rỗng khi chỉ có một. */
  prefix: string;
  state?: RepoState;
}

const CONFIG_FILES = new Set(['tsconfig.json', 'jsconfig.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'manage.py', 'requirements.txt', 'Pipfile', '.gitignore']);
const SAVE_DEBOUNCE_MS = 300;
const RESCAN_DEBOUNCE_MS = 1500;

export class WorkspaceIndex implements vscode.Disposable {
  private readonly indexer: Indexer;
  private readonly toolVersion: string;
  private roots: RootEntry[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changed = new vscode.EventEmitter<WorkspaceGraph>();
  private readonly statusChanged = new vscode.EventEmitter<{ state: 'scanning' | 'ready' | 'error'; text: string }>();
  private current: WorkspaceGraph | undefined;
  private pendingSaves = new Map<string, vscode.TextDocument>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private rescanTimer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  /** Thời gian lần quét toàn bộ gần nhất, hiện trên thanh trạng thái. */
  private lastScanMs = 0;

  readonly onDidChange = this.changed.event;
  readonly onDidChangeStatus = this.statusChanged.event;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.indexer = new Indexer({ wasmDir: vscode.Uri.joinPath(context.extensionUri, 'dist', 'wasm').fsPath });
    // Ngôn ngữ nằm trong khoá cache vì thông báo lỗi cú pháp được lưu trong đó.
    this.toolVersion = `${String((context.extension.packageJSON as { version?: string }).version ?? '0')}:${getLang()}`;
  }

  get graph(): WorkspaceGraph | undefined {
    return this.current;
  }

  /** Lần gọi đầu: đọc cache, quét (chỉ file đổi), rồi bắt đầu theo dõi thay đổi. */
  ensureStarted(): void {
    if (this.started) return;
    this.started = true;
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSaved(doc)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.syncRoots();
        void this.rescanAll();
      }),
    );
    const watcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);
    watcher.onDidCreate((uri) => this.onCreatedOrDeleted(uri), undefined, this.disposables);
    watcher.onDidDelete((uri) => this.onCreatedOrDeleted(uri), undefined, this.disposables);
    this.disposables.push(watcher);
    this.syncRoots();
    void this.rescanAll();
  }

  /** Quét lại mọi thư mục gốc; file không đổi được dùng lại từ lần trước. */
  rescanAll(force = false): Promise<void> {
    return this.enqueue(async () => {
      this.syncRoots(force);
      if (this.roots.length === 0) {
        this.publish({ state: 'ready', text: L('Chưa mở thư mục nào.', 'No folder is open.') });
        return;
      }
      const started = performance.now();
      this.status('scanning', L('Đang quét workspace…', 'Scanning the workspace…'));
      for (const root of this.roots) {
        const previous = force ? undefined : (root.state ?? (await this.loadCache(root)));
        root.state = await this.indexer.scan(root.folder.uri.fsPath, previous ? { previous } : {});
        void this.saveCache(root);
      }
      this.lastScanMs = performance.now() - started;
      this.publish();
    });
  }

  /** Cập nhật danh sách thư mục gốc theo workspace (đồng bộ, để tra đường dẫn được ngay cả trước lần quét đầu). */
  private syncRoots(dropState = false): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const multi = folders.length > 1;
    const old = new Map(this.roots.map((r) => [r.folder.uri.toString(), r]));
    this.roots = folders.map((folder) => {
      const entry: RootEntry = { folder, prefix: multi ? uniqueName(folder, folders) : '' };
      const state = old.get(folder.uri.toString())?.state;
      if (!dropState && state) entry.state = state;
      return entry;
    });
  }

  /** Tìm thư mục gốc và đường dẫn tương đối (dùng `/`) của một file. */
  locate(uri: vscode.Uri): { root: RootEntry; path: string } | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const root = folder && this.roots.find((r) => r.folder.uri.toString() === folder.uri.toString());
    if (!root) return undefined;
    const base = folder.uri.path.endsWith('/') ? folder.uri.path : `${folder.uri.path}/`;
    const inside = process.platform === 'win32' ? uri.path.toLowerCase().startsWith(base.toLowerCase()) : uri.path.startsWith(base);
    if (!inside) return undefined;
    return { root, path: uri.path.slice(base.length) };
  }

  /** Đường dẫn file như trên bản đồ (có tiền tố thư mục gốc nếu có). */
  mapPath(uri: vscode.Uri): string | undefined {
    const hit = this.locate(uri);
    if (!hit) return undefined;
    return hit.root.prefix ? `${hit.root.prefix}/${hit.path}` : hit.path;
  }

  /** Ngược lại với mapPath: đường dẫn trên bản đồ -> Uri thật. */
  uriFor(mapFile: string): vscode.Uri | undefined {
    for (const root of this.roots) {
      if (!root.prefix) return vscode.Uri.joinPath(root.folder.uri, mapFile);
      if (mapFile.startsWith(`${root.prefix}/`)) return vscode.Uri.joinPath(root.folder.uri, mapFile.slice(root.prefix.length + 1));
    }
    return undefined;
  }

  /** "Vừa sửa": so với HEAD cho mọi thư mục gốc; id và đường dẫn đã có tiền tố như trên bản đồ. */
  changes(): Promise<ChangesPayload> {
    let result: ChangesPayload = { status: 'ok', noCommits: false, files: [], changed: [], deleted: [] };
    if (!vscode.workspace.isTrusted) {
      // Workspace chưa tin cậy: không chạy chương trình nào trong thư mục này, kể cả git.
      return Promise.resolve({ ...result, status: 'error', message: L(
          'Workspace chưa được tin cậy nên "Vừa sửa" bị tắt (cần chạy git). Bản đồ, tìm kiếm và trích xuất vẫn dùng được.',
          'The workspace is not trusted, so "Recent changes" is off (it needs to run git). The map, search and extract still work.',
        ),
      });
    }
    return this.enqueue(async () => {
      const messages: string[] = [];
      let okRoots = 0;
      for (const root of this.roots) {
        if (!root.state) continue;
        const report = await analyzeChanges(this.indexer, root.state, root.folder.uri.fsPath);
        if (report.status !== 'ok') {
          messages.push(root.prefix ? `${root.prefix}: ${report.message ?? report.status}` : (report.message ?? report.status));
          if (this.roots.length === 1) result.status = report.status;
          continue;
        }
        okRoots++;
        const id = (x: string) => (root.prefix ? prefixId(root.prefix, x) : x);
        const file = (x: string) => (root.prefix ? `${root.prefix}/${x}` : x);
        result.noCommits ||= report.noCommits;
        result.files.push(...report.files.map((f) => ({ path: file(f.path), status: f.status, ...(f.oldPath ? { oldPath: file(f.oldPath) } : {}) })));
        result.changed.push(...report.changed.map((c) => ({ id: id(c.id), change: c.change })));
        result.deleted.push(
          ...report.deleted.map((d) => ({
            id: id(d.id),
            kind: d.kind,
            qualifiedName: d.qualifiedName,
            file: file(d.file),
            line: d.line,
            stillCalledBy: d.stillCalledBy.map((c) => ({ id: id(c.id), file: file(c.file), line: c.line })),
          })),
        );
      }
      if (okRoots > 0 && result.status !== 'ok') result.status = 'ok';
      if (messages.length) result = { ...result, message: messages.join('; ') };
    }).then(() => result);
  }

  /** Đường dẫn trên bản đồ -> thư mục gốc và đường dẫn trong thư mục đó. */
  private fromMapFile(mapFile: string): { root: RootEntry; path: string } | undefined {
    for (const root of this.roots) {
      if (!root.prefix) return { root, path: mapFile };
      if (mapFile.startsWith(`${root.prefix}/`)) return { root, path: mapFile.slice(root.prefix.length + 1) };
    }
    return undefined;
  }

  private openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
    const key = process.platform === 'win32' ? uri.fsPath.toLowerCase() : uri.fsPath;
    return vscode.workspace.textDocuments.find((d) => (process.platform === 'win32' ? d.uri.fsPath.toLowerCase() : d.uri.fsPath) === key);
  }

  /** Nội dung hiện tại của file: lấy từ editor nếu đang mở (kể cả phần chưa lưu), không thì đọc đĩa. */
  readCurrent(mapFile: string): string | undefined {
    const uri = this.uriFor(mapFile);
    if (!uri) return undefined;
    const doc = this.openDocument(uri);
    if (doc) return doc.getText();
    try {
      return readFileSync(uri.fsPath, 'utf8');
    } catch {
      return undefined;
    }
  }

  /**
   * Quét lại các file đã cũ so với index: đang sửa dở trong editor, hoặc đổi trên đĩa từ lần quét trước.
   * Trả về true nếu đồ thị thay đổi.
   */
  ensureFresh(mapFiles: Iterable<string>): Promise<boolean> {
    const files = [...new Set(mapFiles)];
    let touched = false;
    return this.enqueue(async () => {
      for (const mapFile of files) {
        const hit = this.fromMapFile(mapFile);
        const state = hit?.root.state;
        if (!hit || !state || !state.files.has(hit.path)) continue;
        const uri = vscode.Uri.joinPath(hit.root.folder.uri, hit.path);
        const doc = this.openDocument(uri);
        const info = await stat(uri.fsPath).catch(() => undefined);
        const meta = state.meta.get(hit.path);
        const changedOnDisk = !info || !meta || meta.size !== info.size || meta.mtimeMs !== info.mtimeMs;
        if (!doc?.isDirty && !changedOnDisk) continue;
        const text = doc ? doc.getText() : await readFile(uri.fsPath, 'utf8').catch(() => undefined);
        if (text === undefined) continue;
        state.files.set(hit.path, await this.indexer.indexFile(hit.path, text));
        // Bản chưa lưu: giữ meta cũ để lần sau vẫn coi là cũ và quét lại.
        if (info && !doc?.isDirty) state.meta.set(hit.path, { size: info.size, mtimeMs: info.mtimeMs });
        touched = true;
      }
      if (touched) this.publish();
    }).then(() => touched);
  }

  private onSaved(doc: vscode.TextDocument): void {
    if (doc.uri.scheme !== 'file') return;
    this.pendingSaves.set(doc.uri.toString(), doc);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flushSaves(), SAVE_DEBOUNCE_MS);
  }

  private flushSaves(): Promise<void> {
    const docs = [...this.pendingSaves.values()];
    this.pendingSaves.clear();
    return this.enqueue(async () => {
      let touched = false;
      for (const doc of docs) {
        const hit = this.locate(doc.uri);
        if (!hit?.root.state) continue;
        const name = hit.path.slice(hit.path.lastIndexOf('/') + 1);
        if (CONFIG_FILES.has(name)) {
          this.scheduleRescan();
          continue;
        }
        // File mới hoặc bị bỏ qua (gitignore, quá lớn...) thì để lần quét lại quyết định.
        if (!hit.root.state.files.has(hit.path)) {
          if (this.indexer.adapterFor(hit.path)) this.scheduleRescan();
          continue;
        }
        const info = await stat(doc.uri.fsPath).catch(() => undefined);
        hit.root.state.files.set(hit.path, await this.indexer.indexFile(hit.path, doc.getText()));
        if (info) hit.root.state.meta.set(hit.path, { size: info.size, mtimeMs: info.mtimeMs });
        touched = true;
      }
      if (touched) {
        this.publish();
        for (const root of this.roots) void this.saveCache(root);
      }
    });
  }

  private onCreatedOrDeleted(uri: vscode.Uri): void {
    const path = uri.path;
    if (/[\\/](node_modules|\.git|dist|build|out|\.venv|venv|__pycache__)[\\/]/.test(path)) return;
    const name = path.slice(path.lastIndexOf('/') + 1);
    // Thư mục không có đuôi file: có thể chứa file code, nên cũng quét lại.
    if (CONFIG_FILES.has(name) || this.indexer.adapterFor(name) || !name.includes('.')) this.scheduleRescan();
  }

  private scheduleRescan(): void {
    clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(() => void this.rescanAll(), RESCAN_DEBOUNCE_MS);
  }

  private publish(status?: { state: 'ready' | 'error'; text: string }): void {
    const durationMs = this.lastScanMs;
    const nodes: CodeNode[] = [];
    const edges: CodeEdge[] = [];
    const terms: Record<string, string> = {};
    let files = 0;
    let skipped = 0;
    let problems = 0;
    for (const root of this.roots) {
      if (!root.state) continue;
      const index = buildIndex(root.state);
      files += index.files.length;
      skipped += index.skipped.length;
      problems += index.problems.length;
      const part = root.prefix ? prefixGraph(root.prefix, index.nodes, index.edges) : index;
      nodes.push(...part.nodes);
      edges.push(...part.edges);
      for (const [id, words] of Object.entries(index.terms)) terms[root.prefix ? prefixId(root.prefix, id) : id] = words;
    }
    this.current = { nodes, edges, stats: { files, skipped, problems, durationMs }, terms };
    this.changed.fire(this.current);
    this.status(status?.state ?? 'ready', status?.text ?? L(`Đã quét ${files} file`, `Scanned ${files} ${files === 1 ? 'file' : 'files'}`));
  }

  private status(state: 'scanning' | 'ready' | 'error', text: string): void {
    this.statusChanged.fire({ state, text });
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const next = this.queue.then(job).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.status('error', `${L('Lỗi khi quét', 'Scan error')}: ${message}`);
      reportError(err, 'scan');
    });
    this.queue = next;
    return next;
  }

  private cacheUri(root: RootEntry): vscode.Uri | undefined {
    const base = this.context.storageUri;
    if (!base) return undefined;
    return vscode.Uri.joinPath(base, `index-${hash(root.folder.uri.toString())}.json`);
  }

  private async loadCache(root: RootEntry): Promise<RepoState | undefined> {
    const uri = this.cacheUri(root);
    if (!uri) return undefined;
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      const state = deserializeState(new TextDecoder().decode(bytes), this.toolVersion);
      return state && state.root === root.folder.uri.fsPath ? state : undefined;
    } catch {
      return undefined;
    }
  }

  private async saveCache(root: RootEntry): Promise<void> {
    const uri = this.cacheUri(root);
    if (!uri || !root.state || !this.context.storageUri) return;
    try {
      await vscode.workspace.fs.createDirectory(this.context.storageUri);
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(serializeState(root.state, this.toolVersion)));
    } catch {
      // Cache chỉ để tăng tốc; ghi lỗi thì lần sau quét lại.
    }
  }

  dispose(): void {
    clearTimeout(this.saveTimer);
    clearTimeout(this.rescanTimer);
    for (const d of this.disposables.splice(0)) d.dispose();
    this.changed.dispose();
    this.statusChanged.dispose();
    this.indexer.dispose();
  }
}

function uniqueName(folder: vscode.WorkspaceFolder, all: readonly vscode.WorkspaceFolder[]): string {
  const same = all.filter((f) => f.name === folder.name);
  const base = folder.name.replace(/[/\\:#]/g, '_');
  return same.length > 1 ? `${base}-${folder.index}` : base;
}

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}
