import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { normalizeReviewRelativePath } from './ai';
import { readWorkspaceUtf8 } from './workspaceFileUtf8';
import type { ReviewIssue } from './types';
import type { ApplyIssuesSummary, SkippedFinding } from './types';

const DIAG_SOURCE = 'cg-reviewr';
/** VS Code 对扩展同步单文件体积限制约 50MB，略留余量 */
const MAX_EXT_SYNC_BYTES = 48 * 1024 * 1024;
const SNAPSHOT_DEBOUNCE_MS = 600;

function diskFileByteLength(uri: vscode.Uri): number | undefined {
  if (uri.scheme !== 'file') {
    return undefined;
  }
  try {
    return fs.statSync(uri.fsPath).size;
  } catch {
    return undefined;
  }
}

function formatByteLen(n: number): string {
  if (n < 1024) {
    return `${n} B`;
  }
  if (n < 1024 * 1024) {
    return `${(n / 1024).toFixed(1)} KB`;
  }
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 从 UTF-8 全文按行切分得到锚点行 Range，避免 `openTextDocument` 在 Remote/多根等场景下
 * 误报「>50MB 无法与扩展同步」而无法挂载评论。
 */
function lineRangeFromUtf8Text(text: string, line1: number): { range: vscode.Range; snapshot: string; lineCount: number } {
  const lines = text.split(/\r?\n/);
  const lineCount = Math.max(1, lines.length);
  const zero = Math.min(Math.max(0, line1 - 1), Math.max(0, lineCount - 1));
  const snapshot = lines[zero] ?? '';
  const endChar = snapshot.length;
  return {
    range: new vscode.Range(zero, 0, zero, endChar),
    snapshot,
    lineCount,
  };
}

interface TrackedEntry {
  id: string;
  filePath: string;
  uri: vscode.Uri;
  line1: number;
  snapshot: string;
  severity: 'error' | 'warning';
  comment: string;
  thread?: vscode.CommentThread;
  range?: vscode.Range;
}

export interface CgAiTrackedIssueRow {
  id: string;
  filePath: string;
  line1: number;
  comment: string;
  severity: 'error' | 'warning';
  /** 是否已在编辑器挂载 CommentThread（超大文件可能为 false） */
  mounted: boolean;
}

export class ReviewFeedbackController implements vscode.Disposable {
  private readonly commentController: vscode.CommentController;
  private readonly diagnostics: vscode.DiagnosticCollection;
  private threads: vscode.CommentThread[] = [];
  private tracked: TrackedEntry[] = [];
  private dismissed = new Set<string>();
  private skipped: SkippedFinding[] = [];
  private lastRepoRoot: vscode.Uri | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly docSub: vscode.Disposable;

  constructor(private readonly onSessionChanged?: () => void) {
    this.commentController = vscode.comments.createCommentController(
      'cg-reviewr',
      'CG Reviewer'
    );
    this.commentController.commentingRangeProvider = {
      provideCommentingRanges: () => undefined,
    };
    this.diagnostics = vscode.languages.createDiagnosticCollection(DIAG_SOURCE);
    this.docSub = vscode.workspace.onDidChangeTextDocument((e) => this.scheduleSnapshotCheck(e.document));
  }

  dispose(): void {
    this.clear();
    this.docSub.dispose();
    this.commentController.dispose();
    this.diagnostics.dispose();
  }

  clear(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    for (const t of this.threads) {
      t.dispose();
    }
    this.threads = [];
    this.tracked = [];
    this.dismissed.clear();
    this.skipped = [];
    this.diagnostics.clear();
    this.onSessionChanged?.();
  }

  getSkipped(): readonly SkippedFinding[] {
    return this.skipped;
  }

  /** 未忽略、用于树视图与跳转的条目（含未挂载评论的大文件项） */
  getActiveTracked(): readonly TrackedEntry[] {
    return this.tracked.filter((t) => !this.dismissed.has(t.id));
  }

  listForExplorer(): CgAiTrackedIssueRow[] {
    return this.getActiveTracked().map((t) => ({
      id: t.id,
      filePath: t.filePath,
      line1: t.line1,
      comment: t.comment,
      severity: t.severity,
      mounted: Boolean(t.thread),
    }));
  }

  dismissIssue(id: string): void {
    if (!this.dismissed.has(id)) {
      this.dismissed.add(id);
    }
    const t = this.tracked.find((x) => x.id === id);
    if (t?.thread) {
      const ix = this.threads.indexOf(t.thread);
      if (ix >= 0) {
        this.threads.splice(ix, 1);
      }
      t.thread.dispose();
      t.thread = undefined;
    }
    this.rebuildDiagnostics();
    this.onSessionChanged?.();
  }

  async goToIssue(id: string): Promise<void> {
    const t = this.tracked.find((x) => x.id === id);
    if (!t) {
      return;
    }
    const line1 = t.line1;
    const existing = this.findOpenDocument(t.uri);
    let posLine: number;
    if (existing) {
      posLine = Math.min(Math.max(0, line1 - 1), Math.max(0, existing.lineCount - 1));
    } else {
      const read = await readWorkspaceUtf8(t.uri);
      if (!read.ok) {
        const detail =
          read.reason === 'too_large'
            ? `体积超过约 ${formatByteLen(MAX_EXT_SYNC_BYTES)}（${read.detail ?? ''}）`
            : (read.detail ?? read.reason);
        vscode.window.showWarningMessage(`无法读取 ${t.filePath}：${detail}`);
        return;
      }
      posLine = lineRangeFromUtf8Text(read.text, line1).range.start.line;
    }
    const pos = new vscode.Position(posLine, 0);
    const ok = await this.openUriAtPosition(t.uri, pos);
    if (!ok) {
      void vscode.window.showWarningMessage(
        `无法打开 ${t.filePath}（编辑器同步限制）。请先在资源管理器中打开该文件，再点一次审查项；或从访达/资源管理器确认路径。`
      );
      if (t.uri.scheme === 'file') {
        try {
          await vscode.commands.executeCommand('revealFileInOS', this.alignUriToWorkspace(t.uri));
        } catch {
          /* 忽略 */
        }
      }
    }
  }

  /** 在下一条 / 上一条间循环（仅含仍有效的跟踪项） */
  async focusAdjacentIssue(delta: 1 | -1): Promise<void> {
    const active = this.getActiveTracked();
    if (!active.length) {
      return;
    }
    const doc = vscode.window.activeTextEditor?.document;
    let idx = 0;
    if (doc) {
      const cur = active.findIndex((t) => t.uri.toString() === doc.uri.toString());
      if (cur >= 0) {
        idx = cur;
      }
    }
    const next = (idx + delta + active.length) % active.length;
    await this.goToIssue(active[next].id);
  }

  /**
   * 用「工作区文件夹 + 相对路径」重建 URI，减轻多根/子仓与 Git root 拼出的路径
   * 与 VS Code 内部表示不一致时触发的「50MB 无法同步」假阳性。
   */
  private alignUriToWorkspace(uri: vscode.Uri): vscode.Uri {
    if (uri.scheme !== 'file') {
      return uri;
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      return uri;
    }
    const root = folder.uri.fsPath;
    const fp = uri.fsPath;
    if (fp !== root && !fp.startsWith(root + path.sep)) {
      return uri;
    }
    const rel = path.relative(root, fp).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..')) {
      return uri;
    }
    return vscode.Uri.joinPath(folder.uri, ...rel.split('/').filter((s) => s.length > 0));
  }

  private findOpenDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find(
      (d) =>
        d.uri.toString() === uri.toString() ||
        (d.uri.scheme === 'file' && uri.scheme === 'file' && d.uri.fsPath === uri.fsPath)
    );
  }

  /** 尽量打开文件并定位到 pos；失败返回 false（已尝试 URI 对齐、vscode.open 与短轮询）。 */
  private async openUriAtPosition(uri: vscode.Uri, pos: vscode.Position): Promise<boolean> {
    const aligned = this.alignUriToWorkspace(uri);
    const candidates = [aligned, uri].filter((u, i, arr) => arr.findIndex((x) => x.toString() === u.toString()) === i);
    const opts: vscode.TextDocumentShowOptions = {
      preview: true,
      selection: new vscode.Range(pos, pos),
    };

    for (const cand of candidates) {
      const open = this.findOpenDocument(cand);
      if (open) {
        const ed = await vscode.window.showTextDocument(open, opts);
        ed.revealRange(opts.selection!, vscode.TextEditorRevealType.InCenter);
        ed.selection = new vscode.Selection(pos, pos);
        return true;
      }
    }

    for (const cand of candidates) {
      try {
        const ed = await vscode.window.showTextDocument(cand, opts);
        ed.revealRange(opts.selection!, vscode.TextEditorRevealType.InCenter);
        ed.selection = new vscode.Selection(pos, pos);
        return true;
      } catch {
        /* 换下一候选 URI */
      }
    }

    for (const cand of candidates) {
      try {
        await vscode.commands.executeCommand('vscode.open', cand);
        for (let i = 0; i < 50; i++) {
          await new Promise<void>((r) => setTimeout(r, 40));
          const doc = this.findOpenDocument(cand);
          if (doc) {
            const ed = await vscode.window.showTextDocument(doc, opts);
            ed.revealRange(opts.selection!, vscode.TextEditorRevealType.InCenter);
            ed.selection = new vscode.Selection(pos, pos);
            return true;
          }
        }
      } catch {
        /* 下一候选 */
      }
    }
    return false;
  }

  private resolveTargetUri(repoRoot: vscode.Uri, filePath: string): vscode.Uri | undefined {
    const rel = filePath.replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (!rel || rel.includes('..')) {
      return undefined;
    }
    const segments = rel.split('/').filter((s) => s.length > 0);
    return vscode.Uri.joinPath(repoRoot, ...segments);
  }

  private async safeStatSize(uri: vscode.Uri): Promise<number | undefined> {
    try {
      const st = await vscode.workspace.fs.stat(uri);
      return st.size;
    } catch {
      return undefined;
    }
  }

  private scheduleSnapshotCheck(doc: vscode.TextDocument): void {
    if (doc.uri.scheme !== 'file') {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => this.applySnapshotHeuristic(doc), SNAPSHOT_DEBOUNCE_MS);
  }

  /** 行内容与审查时不一致则视为已修复，自动移除该条 */
  private applySnapshotHeuristic(doc: vscode.TextDocument): void {
    const uriStr = doc.uri.toString();
    let changed = false;
    for (const t of this.tracked) {
      if (this.dismissed.has(t.id) || t.uri.toString() !== uriStr) {
        continue;
      }
      const z = t.line1 - 1;
      if (z < 0 || z >= doc.lineCount) {
        this.dismissIssue(t.id);
        changed = true;
        continue;
      }
      const now = doc.lineAt(z).text;
      if (now !== t.snapshot) {
        this.dismissIssue(t.id);
        changed = true;
      }
    }
    if (changed) {
      this.onSessionChanged?.();
    }
  }

  private rebuildDiagnostics(): void {
    this.diagnostics.clear();
    const byUri = new Map<string, { uri: vscode.Uri; list: vscode.Diagnostic[] }>();
    for (const t of this.tracked) {
      if (this.dismissed.has(t.id) || !t.range) {
        continue;
      }
      const key = t.uri.toString();
      const bucket = byUri.get(key) ?? { uri: t.uri, list: [] };
      const sev =
        t.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
      const d = new vscode.Diagnostic(
        t.range,
        t.comment.replace(/\s+/g, ' ').slice(0, 500),
        sev
      );
      d.source = DIAG_SOURCE;
      d.code = t.id;
      bucket.list.push(d);
      byUri.set(key, bucket);
    }
    for (const { uri, list } of byUri.values()) {
      this.diagnostics.set(uri, list);
    }
  }

  async applyIssues(repoRoot: vscode.Uri, issues: ReviewIssue[]): Promise<ApplyIssuesSummary> {
    this.clear();
    this.lastRepoRoot = repoRoot;
    const skipped: SkippedFinding[] = [];
    let idSeq = 0;
    const makeId = () => `cg-${++idSeq}`;

    const byFile = new Map<string, ReviewIssue[]>();
    for (const i of issues) {
      const key = normalizeReviewRelativePath(i.filePath);
      const arr = byFile.get(key) ?? [];
      arr.push(i);
      byFile.set(key, arr);
    }

    for (const [fp, list] of byFile) {
      const rawUri = this.resolveTargetUri(repoRoot, fp);
      if (!rawUri) {
        skipped.push({ filePath: fp, reason: '无法解析为仓库内路径' });
        continue;
      }
      const uri = this.alignUriToWorkspace(rawUri);
      const size = await this.safeStatSize(uri);
      const diskBytes = diskFileByteLength(uri);
      /** 工作区 stat 在 Remote/虚拟卷上可能虚高；本机 fs 可信时仍尝试读文件挂载评论 */
      const statFalsePositiveHuge =
        size !== undefined &&
        size > MAX_EXT_SYNC_BYTES &&
        diskBytes !== undefined &&
        diskBytes <= MAX_EXT_SYNC_BYTES;
      if (size !== undefined && size > MAX_EXT_SYNC_BYTES && !statFalsePositiveHuge) {
        const sizeHint =
          diskBytes !== undefined && diskBytes !== size
            ? `（工作区 API 上报 ${formatByteLen(size)}，本机磁盘 fs.stat 为 ${formatByteLen(diskBytes)}）`
            : '';
        skipped.push({
          filePath: fp,
          reason: `文件约 ${formatByteLen(size)}，超过扩展可同步上限（约 50MB）${sizeHint}，已跳过编辑器内挂载；可在侧栏「CG 审查」查看。`,
        });
        for (const issue of list) {
          const id = makeId();
          this.tracked.push({
            id,
            filePath: fp,
            uri,
            line1: Math.max(1, issue.line),
            snapshot: '',
            severity: issue.severity,
            comment: issue.comment,
          });
        }
        continue;
      }

      const readOnce = await readWorkspaceUtf8(uri);
      if (!readOnce.ok) {
        const detail =
          readOnce.reason === 'too_large'
            ? `体积超过约 ${formatByteLen(MAX_EXT_SYNC_BYTES)}（${readOnce.detail ?? ''}）`
            : (readOnce.detail ?? '读取失败');
        skipped.push({ filePath: fp, reason: `无法读取文件：${detail}` });
        for (const issue of list) {
          const id = makeId();
          this.tracked.push({
            id,
            filePath: fp,
            uri,
            line1: Math.max(1, issue.line),
            snapshot: '',
            severity: issue.severity,
            comment: issue.comment,
          });
        }
        continue;
      }

      for (const issue of list) {
        const id = makeId();
        const line1 = Math.max(1, issue.line);
        const { range, snapshot } = lineRangeFromUtf8Text(readOnce.text, line1);

        const thread = this.commentController.createCommentThread(uri, range, []);
        const md = new vscode.MarkdownString(issue.comment);
        md.isTrusted = true;
        thread.comments = [
          {
            author: { name: 'CG Reviewer' },
            body: md,
            mode: vscode.CommentMode.Preview,
          },
        ];
        thread.canReply = false;
        thread.label = issue.severity === 'error' ? '业务风险' : '审查建议';
        this.threads.push(thread);

        this.tracked.push({
          id,
          filePath: fp,
          uri,
          line1,
          snapshot,
          severity: issue.severity,
          comment: issue.comment,
          thread,
          range,
        });
      }
    }

    this.skipped = skipped;
    this.rebuildDiagnostics();

    const firstOpen = this.tracked.find((t) => t.thread && !this.dismissed.has(t.id));
    if (firstOpen) {
      try {
        let posLine: number;
        const existing = this.findOpenDocument(firstOpen.uri);
        if (existing) {
          const line0 = Math.max(0, firstOpen.line1 - 1);
          posLine = Math.min(line0, Math.max(0, existing.lineCount - 1));
        } else {
          const r = await readWorkspaceUtf8(firstOpen.uri);
          posLine = r.ok
            ? lineRangeFromUtf8Text(r.text, firstOpen.line1).range.start.line
            : Math.max(0, firstOpen.line1 - 1);
        }
        const pos = new vscode.Position(posLine, 0);
        await this.openUriAtPosition(firstOpen.uri, pos);
      } catch {
        /* 首条自动展开失败不阻断审查结果 */
      }
    }

    this.onSessionChanged?.();
    return {
      appliedCount: this.tracked.filter((t) => t.thread).length,
      skipped,
    };
  }
}

export function formatHunksForPrompt(snippets: { filePath: string; anchorLineNew: number; snippet: string }[]): string {
  return snippets
    .map(
      (s, idx) =>
        `### Hunk ${idx + 1}: ${s.filePath}\n锚点行(新文件 1-based): ${s.anchorLineNew}\n\n${s.snippet}\n`
    )
    .join('\n');
}
