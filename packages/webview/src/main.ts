import { isToWebviewMessage, type ToExtensionMessage, type ToWebviewMessage } from '@codemap/core';

interface VsCodeApi {
  postMessage(message: ToExtensionMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

function render(message: ToWebviewMessage): void {
  switch (message.type) {
    case 'init': {
      const title = document.getElementById('workspace-name');
      if (title) {
        // Luôn dùng textContent: tên workspace là dữ liệu của người dùng.
        title.textContent = message.workspaceName ?? '(chưa mở workspace nào)';
      }
      break;
    }
  }
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (isToWebviewMessage(event.data)) {
    render(event.data);
  }
});

vscode.postMessage({ type: 'ready' });
