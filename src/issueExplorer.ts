import * as vscode from 'vscode';
import type { SkippedFinding } from './types';
import type { CgAiTrackedIssueRow, ReviewFeedbackController } from './comments';

type TreeEl =
  | { k: 'skip'; sk: SkippedFinding }
  | { k: 'file'; path: string }
  | { k: 'issue'; row: CgAiTrackedIssueRow };

export class CgAiIssueExplorer implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly treeView: vscode.TreeView<TreeEl>;
  private readonly provider: vscode.TreeDataProvider<TreeEl>;

  constructor(private readonly feedback: ReviewFeedbackController) {
    this.provider = {
      onDidChangeTreeData: this.emitter.event,
      getTreeItem: (el: TreeEl) => this.mkItem(el),
      getChildren: (el?: TreeEl) => this.children(el),
    };
    this.treeView = vscode.window.createTreeView('cgAiReviewer.issues', {
      treeDataProvider: this.provider,
      showCollapseAll: true,
    });
    this.refresh();
  }

  dispose(): void {
    this.treeView.dispose();
  }

  refresh(): void {
    const n = this.feedback.listForExplorer().length;
    this.treeView.badge = n > 0 ? { value: n, tooltip: `${n} 条审查项` } : undefined;
    this.treeView.description = n > 0 ? `${n} 项` : undefined;
    this.emitter.fire();
  }

  private children(el?: TreeEl): TreeEl[] {
    if (!el) {
      const out: TreeEl[] = [];
      for (const sk of this.feedback.getSkipped()) {
        out.push({ k: 'skip', sk });
      }
      const rows = this.feedback.listForExplorer();
      const files = [...new Set(rows.map((r) => r.filePath))].sort();
      for (const p of files) {
        out.push({ k: 'file', path: p });
      }
      return out;
    }
    if (el.k === 'file') {
      return this.feedback
        .listForExplorer()
        .filter((r) => r.filePath === el.path)
        .map((row) => ({ k: 'issue', row }));
    }
    return [];
  }

  private mkItem(el: TreeEl): vscode.TreeItem {
    if (el.k === 'skip') {
      const it = new vscode.TreeItem(el.sk.filePath, vscode.TreeItemCollapsibleState.None);
      it.description = el.sk.reason.replace(/\s+/g, ' ').slice(0, 120);
      it.tooltip = el.sk.reason;
      it.iconPath = new vscode.ThemeIcon('warning');
      it.contextValue = 'cgAiSkip';
      return it;
    }
    if (el.k === 'file') {
      const n = this.feedback.listForExplorer().filter((r) => r.filePath === el.path).length;
      const it = new vscode.TreeItem(el.path, vscode.TreeItemCollapsibleState.Expanded);
      it.description = `${n} 条`;
      it.iconPath = new vscode.ThemeIcon('file');
      it.contextValue = 'cgAiFile';
      return it;
    }
    const { row } = el;
    const sev = row.severity === 'error' ? 'E' : 'W';
    const short = row.comment.replace(/\s+/g, ' ').trim().slice(0, 56);
    const it = new vscode.TreeItem(`[${sev}] ${short}`, vscode.TreeItemCollapsibleState.None);
    it.description = `L${row.line1}${row.mounted ? '' : ' · 未挂载'}`;
    it.tooltip = new vscode.MarkdownString(row.comment);
    it.tooltip.isTrusted = true;
    it.iconPath = new vscode.ThemeIcon(row.severity === 'error' ? 'error' : 'warning');
    it.contextValue = 'cgAiIssue';
    it.id = row.id;
    it.command = {
      command: 'cgAiReviewer.goToIssue',
      title: '打开位置',
      arguments: [row.id],
    };
    return it;
  }
}
