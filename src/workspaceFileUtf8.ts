import * as vscode from 'vscode';

/** 与 `comments.ts` 中内联评论上限一致：避免扩展宿主一次性载入过大 UTF-8 文本。 */
export const MAX_WORKSPACE_UTF8_BYTES = 48 * 1024 * 1024;

export type ReadWorkspaceUtf8Result =
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'io_error'; detail?: string };

/**
 * 通过 FileSystemProvider 读 UTF-8，**不经** `openTextDocument`，可避开「>50MB 无法与扩展同步」类限制。
 */
export async function readWorkspaceUtf8(uri: vscode.Uri): Promise<ReadWorkspaceUtf8Result> {
  try {
    const data = await vscode.workspace.fs.readFile(uri);
    if (data.byteLength > MAX_WORKSPACE_UTF8_BYTES) {
      return {
        ok: false,
        reason: 'too_large',
        detail: `${Math.round(data.byteLength / (1024 * 1024))} MB`,
      };
    }
    return { ok: true, text: new TextDecoder('utf-8').decode(data) };
  } catch (e) {
    return {
      ok: false,
      reason: 'io_error',
      detail: e instanceof Error ? e.message : String(e),
    };
  }
}

/** 直接写回磁盘，同样避免依赖文本模型同步。 */
export async function writeWorkspaceUtf8(uri: vscode.Uri, text: string): Promise<void> {
  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
}
