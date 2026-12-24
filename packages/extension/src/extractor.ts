import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { CodeGraph, extract, extractRoute, findRoute, type ExtractAction, type ExtractOptions, type ExtractPreview, type ExtractResult } from '@codemap/core';
import { gitInfo } from '@codemap/core/node';
import type { WorkspaceIndex } from './workspaceIndex';

const PREVIEW_CHARS = 20_000;

export interface ExtractReply {
  preview?: ExtractPreview;
  done?: { ok: boolean; text: string };
}

/** Tạo Markdown trích xuất từ nội dung hiện tại (kể cả chưa lưu) và thực hiện Sao chép / Lưu / Mở. */
export class Extractor {
  constructor(private readonly index: WorkspaceIndex) {}

  async run(id: string, options: ExtractOptions, action: ExtractAction, routeTo?: string): Promise<ExtractReply> {
    let result = await this.build(id, options, routeTo);
    if (!result) {
      return { done: { ok: false, text: routeTo ? 'Không có đường đi giữa hai điểm này.' : 'Không tìm thấy mục này trên bản đồ (có thể vừa bị xoá).' } };
    }
    // Index cũ hơn nội dung hiện tại thì quét lại các file liên quan rồi làm lại.
    if (await this.index.ensureFresh([...result.files, this.index.graph?.nodes.find((n) => n.id === id)?.file ?? ''])) {
      result = (await this.build(id, options, routeTo)) ?? result;
    }
    const node = this.index.graph?.nodes.find((n) => n.id === id);
    const name = node ? (node.kind === 'file' ? node.file.split('/').pop() ?? 'trich-xuat' : node.qualifiedName) : 'trich-xuat';
    if (action === 'preview') return { preview: toPreview(id, result) };
    if (action === 'open') {
      const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: result.markdown });
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
      return { done: { ok: true, text: 'Đã mở trong tab mới.' } };
    }
    if (result.secrets.length > 0 && !(await confirmSecrets(result, action))) {
      return { done: { ok: false, text: 'Đã huỷ vì có chuỗi giống khóa bí mật.' } };
    }
    if (action === 'copy') {
      await vscode.env.clipboard.writeText(result.markdown);
      return { done: { ok: true, text: `Đã sao chép ${result.lines} dòng code (khoảng ${result.estimatedTokens} token, ước lượng).` } };
    }
    // Gợi ý lưu cạnh file nguồn; người dùng chọn chỗ khác trong hộp thoại.
    const sourceUri = node ? this.index.uriFor(node.file) : undefined;
    const base = sourceUri ? vscode.Uri.file(dirname(sourceUri.fsPath)) : vscode.workspace.workspaceFolders?.[0]?.uri;
    const fileName = `${name.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 80) || 'trich-xuat'}.md`;
    const target = await vscode.window.showSaveDialog({
      ...(base ? { defaultUri: vscode.Uri.joinPath(base, fileName) } : {}),
      filters: { Markdown: ['md'] },
      saveLabel: 'Lưu trích xuất',
    });
    if (!target) return { done: { ok: false, text: 'Đã huỷ lưu.' } };
    await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(result.markdown));
    return { done: { ok: true, text: `Đã lưu ${vscode.workspace.asRelativePath(target)}.` } };
  }

  private async build(id: string, options: ExtractOptions, routeTo?: string): Promise<ExtractResult | undefined> {
    const graph = this.index.graph;
    if (!graph) return undefined;
    const node = graph.nodes.find((n) => n.id === id);
    if (!node) return undefined;
    const uri = this.index.uriFor(node.file);
    const git = uri ? await gitInfo(dirname(uri.fsPath)) : {};
    const codeGraph = new CodeGraph(graph.nodes, graph.edges);
    const ctx = {
      readFile: (file: string) => this.index.readCurrent(file),
      ...(git.branch ? { branch: git.branch } : {}),
      ...(git.commit ? { commit: git.commit } : {}),
    };
    if (routeTo) {
      const route = findRoute(codeGraph, id, routeTo);
      return route.direction === 'none' ? undefined : extractRoute(codeGraph, route.steps, options, ctx);
    }
    return extract(codeGraph, id, options, ctx);
  }
}

function toPreview(id: string, r: ExtractResult): ExtractPreview {
  return {
    id,
    lines: r.lines,
    estimatedTokens: r.estimatedTokens,
    files: r.files,
    secrets: r.secrets,
    missing: r.missing,
    truncated: r.truncated,
    preview: r.markdown.slice(0, PREVIEW_CHARS),
    previewTruncated: r.markdown.length > PREVIEW_CHARS,
  };
}

async function confirmSecrets(r: ExtractResult, action: ExtractAction): Promise<boolean> {
  const list = r.secrets
    .slice(0, 5)
    .map((s) => `${s.file}:${s.line} (${s.kind})`)
    .join('\n');
  const more = r.secrets.length > 5 ? `\n... và ${r.secrets.length - 5} chỗ khác` : '';
  const go = action === 'copy' ? 'Vẫn sao chép' : 'Vẫn lưu';
  const pick = await vscode.window.showWarningMessage(
    `Đoạn trích có ${r.secrets.length} chỗ trông giống khóa bí mật. Kiểm tra trước khi gửi cho người khác hoặc dán vào AI.`,
    { modal: true, detail: `${list}${more}` },
    go,
  );
  return pick === go;
}
