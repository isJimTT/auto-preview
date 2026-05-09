import * as vscode from 'vscode';
import * as path from 'path';
import * as cp from 'child_process';

/** 仅包含本扩展用到的 Git 扩展 API 子集（与 vscode 内置 git.d.ts 对齐） */
export interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: { value: string };
  readonly state: {
    readonly indexChanges: readonly { readonly uri: vscode.Uri }[];
  };
  /** 运行时可能是 string、string[] 等，见 getStagedUnifiedDiff 归一化 */
  diffIndexWithHEAD(): Promise<unknown>;
  diffIndexWithHEAD(path: string): Promise<unknown>;
  commit(message: string, options?: Record<string, unknown>): Promise<void>;
}

export interface GitExtensionApi {
  readonly repositories: readonly GitRepository[];
  getRepository(uri: vscode.Uri): GitRepository | null;
}

export interface GitExtensionExports {
  getAPI(version: number): GitExtensionApi;
}

const GIT_EXT_ACTIVATE_MS = 45_000;

export async function getGitApi(): Promise<GitExtensionApi | undefined> {
  const ext = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
  if (!ext) {
    return undefined;
  }
  if (!ext.isActive) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ext.activate(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(
                `内置 Git 扩展 (vscode.git) 在 ${GIT_EXT_ACTIVATE_MS / 1000}s 内未完成激活，审查无法继续。请在扩展宿主窗口执行「重载窗口」或检查是否禁用了内置 Git。`
              )
            );
          }, GIT_EXT_ACTIVATE_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
  return ext.exports.getAPI(1);
}

export function pickRepository(
  git: GitExtensionApi,
  workspaceHint?: vscode.Uri
): GitRepository | undefined {
  if (workspaceHint) {
    const hit = git.getRepository(workspaceHint);
    if (hit) {
      return hit;
    }
  }
  const folders = vscode.workspace.workspaceFolders;
  if (folders?.length) {
    for (const f of folders) {
      const r = git.getRepository(f.uri);
      if (r) {
        return r;
      }
    }
  }
  return git.repositories[0];
}

/** Git API 的 Change 项（无参 diffIndexWithHEAD 可能返回 Change[]，不含 diff 文本） */
function isGitChangeLike(o: Record<string, unknown>): boolean {
  const uri = o.uri;
  return (
    'status' in o &&
    uri !== null &&
    typeof uri === 'object' &&
    typeof (uri as { fsPath?: unknown }).fsPath === 'string'
  );
}

/** 从 Git 扩展可能返回的「单段 diff」结构里取出文本，避免 String(obj) -> [object Object] */
function stringifyDiffFragment(part: unknown): string {
  if (typeof part === 'string') {
    return part;
  }
  if (part == null) {
    return '';
  }
  if (part instanceof Uint8Array) {
    return Buffer.from(part).toString('utf8');
  }
  if (typeof part === 'object' && !Array.isArray(part)) {
    const o = part as Record<string, unknown>;
    if (isGitChangeLike(o)) {
      return '';
    }
    for (const key of ['diff', 'patch', 'content', 'value', 'body', 'text', 'hunks', 'unified', 'raw']) {
      const v = o[key];
      if (typeof v === 'string' && v.length > 0) {
        return v;
      }
    }
    return '';
  }
  return '';
}

/** 从「整段返回值」对象里取 unified diff 文本（部分 API 返回 { diff: string } 等） */
function stringifyWholeDiffResult(raw: unknown): string | undefined {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw) || raw instanceof Uint8Array) {
    return undefined;
  }
  const o = raw as Record<string, unknown>;
  for (const key of ['diff', 'patch', 'content', 'value', 'body', 'text', 'unified', 'raw']) {
    const v = o[key];
    if (typeof v === 'string' && v.length > 0) {
      return v;
    }
  }
  return undefined;
}

function toUnifiedDiffString(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw;
  }
  const whole = stringifyWholeDiffResult(raw);
  if (whole !== undefined) {
    return whole;
  }
  if (Array.isArray(raw)) {
    return raw.map((part) => stringifyDiffFragment(part)).filter((s) => s.length > 0).join('\n\n');
  }
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw).toString('utf8');
  }
  if (raw != null && typeof (raw as { toString?: () => string }).toString === 'function') {
    const s = (raw as { toString: () => string }).toString();
    if (typeof s === 'string' && s !== '[object Object]') {
      return s;
    }
  }
  return '';
}

async function aggregatePerFileStagedDiff(repo: GitRepository): Promise<string> {
  const root = repo.rootUri.fsPath;
  const parts: string[] = [];
  for (const ch of repo.state.indexChanges) {
    const rel = path.relative(root, ch.uri.fsPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..')) {
      continue;
    }
    try {
      const chunk = toUnifiedDiffString(await repo.diffIndexWithHEAD(rel));
      if (chunk.trim()) {
        parts.push(chunk.trim());
      }
    } catch {
      /* 单文件 diff 不可用时跳过 */
    }
  }
  return parts.join('\n\n');
}

function runGitDiffCached(cwd: string): string {
  try {
    return cp.execSync('git diff --cached', {
      cwd,
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
  } catch {
    return '';
  }
}

/**
 * 暂存区（index）相对 HEAD 的 unified diff。
 * 部分环境下无参 `diffIndexWithHEAD()` 会返回空，但 `indexChanges` 非空，此时按文件聚合或回退 `git diff --cached`。
 */
export async function getStagedUnifiedDiff(repo: GitRepository): Promise<string> {
  let unified = toUnifiedDiffString(await repo.diffIndexWithHEAD()).trim();
  if (unified) {
    return unified;
  }
  unified = (await aggregatePerFileStagedDiff(repo)).trim();
  if (unified) {
    return unified;
  }
  return runGitDiffCached(repo.rootUri.fsPath).trim();
}

export function normalizeRepoPath(repoRoot: vscode.Uri, fsPath: string): string {
  const root = repoRoot.fsPath.replace(/\\/g, '/');
  let p = fsPath.replace(/\\/g, '/');
  if (p.startsWith(root)) {
    p = p.slice(root.length).replace(/^\//, '');
  }
  return p;
}
