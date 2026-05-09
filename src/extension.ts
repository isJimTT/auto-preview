import * as vscode from 'vscode';
import * as path from 'path';
import { readCgAiSettings, SECRET_API_KEY, normalizeApiKeyInput } from './config';
import { getGitApi, getStagedUnifiedDiff, pickRepository } from './git';
import { extractStagedSnippets } from './diffEngine';
import { prepareCgRulesDelivery, assertWorkspaceHasCgRules, isCgRulesWorkspaceRelative } from './context';
import { sanitizeCgRulesMarkdown } from './cgrulesSanitize';
import { readWorkspaceUtf8, writeWorkspaceUtf8 } from './workspaceFileUtf8';
import { buildSystemPrompt, buildUserPrompt, createAiProvider, mergeReviewIssues, dedupeIssuesByFileLine, readStoredApiKey } from './ai';
import { formatHunksForPrompt, ReviewFeedbackController } from './comments';
import { CgAiIssueExplorer } from './issueExplorer';
import type { ReviewIssue } from './types';

let feedback!: ReviewFeedbackController;
let issuesExplorer!: CgAiIssueExplorer;
let statusBar: vscode.StatusBarItem | undefined;
let navBar: vscode.StatusBarItem | undefined;
let cgLog: vscode.OutputChannel | undefined;

function logCg(message: string): void {
  cgLog?.appendLine(`[${new Date().toISOString()}] ${message}`);
}

async function ensureApiKeyConfigured(context: vscode.ExtensionContext): Promise<void> {
  const existing = await readStoredApiKey(context.secrets);
  if (existing) {
    return;
  }
  const key = await vscode.window.showInputBox({
    title: 'CG Reviewer — 配置 API Key',
    prompt: '密钥保存在本机 SecretStorage，不会写入 settings.json',
    password: true,
    ignoreFocusOut: true,
  });
  if (key === undefined) {
    throw new Error('未配置 API Key，已取消审查');
  }
  const normalized = normalizeApiKeyInput(key);
  if (!normalized) {
    throw new Error('API Key 为空，已取消审查');
  }
  await context.secrets.store(SECRET_API_KEY, normalized);
  vscode.window.showInformationMessage('API Key 已保存');
}

async function runStagedReview(
  context: vscode.ExtensionContext,
  token: vscode.CancellationToken,
  progress: vscode.Progress<{ message?: string; increment?: number }>
): Promise<{ errorCount: number; warningCount: number }> {
  const settings = readCgAiSettings();
  progress.report({ message: '连接 Git 与读取暂存区…' });
  const git = await getGitApi();
  if (!git) {
    throw new Error('未找到内置 Git 扩展（vscode.git）');
  }
  const repo = pickRepository(git);
  if (!repo) {
    throw new Error('当前工作区没有可用的 Git 仓库');
  }
  await assertWorkspaceHasCgRules(repo.rootUri);
  const diff = await getStagedUnifiedDiff(repo);
  if (!diff.trim()) {
    throw new Error('暂存区为空，没有可审查的改动。请先用 git add 将改动加入暂存区后再运行本命令。');
  }
  progress.report({ message: '解析暂存区 Diff 与 Hunk…' });
  const stagedHints = repo.state.indexChanges
    .map((ch) => path.relative(repo.rootUri.fsPath, ch.uri.fsPath).replace(/\\/g, '/'))
    .filter((rel) => rel.length > 0 && !rel.startsWith('..'));
  const snippets = extractStagedSnippets(diff, settings.contextLines, stagedHints);
  if (!snippets.length) {
    throw new Error('未能从暂存区 Diff 中解析出 Hunk。');
  }
  const touched = [...new Set(snippets.map((s) => s.filePath))];
  const hunksText = formatHunksForPrompt(snippets);
  progress.report({ message: '加载 .cgrules 与计算请求分批…' });
  const delivery = await prepareCgRulesDelivery(settings, touched, snippets, hunksText.length);
  const provider = createAiProvider(settings);
  const multi = delivery.mode === 'multi';
  const system = buildSystemPrompt({ ruleBatching: multi });
  let issues: ReviewIssue[];
  if (delivery.mode === 'single') {
    progress.report({ message: '调用模型审查（单轮）…' });
    issues = await provider.reviewJson({
      system,
      user: buildUserPrompt({
        rules: delivery.hintLine + delivery.rulesText,
        hunks: hunksText,
      }),
      cancellationToken: token,
      secrets: context.secrets,
    });
  } else {
    const total = delivery.ruleBatches.length;
    const concurrency = Math.max(1, Math.min(8, Math.floor(settings.reviewRuleBatchConcurrency)));
    const rounds: ReviewIssue[][] = [];
    for (let start = 0; start < total; start += concurrency) {
      if (token.isCancellationRequested) {
        throw new vscode.CancellationError();
      }
      const end = Math.min(start + concurrency, total);
      progress.report({
        message: `调用模型：规则批次 ${start + 1}–${end} / ${total}（并发 ${end - start}）…`,
      });
      const slice = delivery.ruleBatches.slice(start, end);
      const chunk = await Promise.all(
        slice.map((batch, j) => {
          const i = start + j;
          return provider.reviewJson({
            system,
            user: buildUserPrompt({
              rules: delivery.hintLine + batch,
              hunks: hunksText,
              batchIndex: i + 1,
              batchTotal: total,
            }),
            cancellationToken: token,
            secrets: context.secrets,
          });
        })
      );
      rounds.push(...chunk);
    }
    issues = mergeReviewIssues(rounds);
  }
  issues = dedupeIssuesByFileLine(issues);
  progress.report({ message: '写入编辑器评论与诊断…' });
  const summary = await feedback.applyIssues(repo.rootUri, issues);
  issuesExplorer.refresh();
  if (summary.skipped.length > 0) {
    vscode.window.showWarningMessage(
      `有 ${summary.skipped.length} 个文件未挂载完整内联评论（体积限制或无法打开），可在资源管理器「CG 审查」中查看全部项并跳转。`
    );
  }
  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  return { errorCount, warningCount };
}

function setStatus(text: string, tooltip?: string): void {
  if (!statusBar) {
    return;
  }
  statusBar.text = text;
  statusBar.tooltip = tooltip;
}

const CG_STATUS_IDLE = { text: '$(shield) CG', tooltip: 'CG Reviewer：点击审查暂存区' };

function resetIdleCgStatus(): void {
  setStatus(CG_STATUS_IDLE.text, CG_STATUS_IDLE.tooltip);
}

function updateNavBadge(): void {
  if (!navBar) {
    return;
  }
  const list = feedback.listForExplorer();
  if (!list.length) {
    navBar.hide();
    return;
  }
  navBar.text = `$(list-unordered) ${list.length}`;
  navBar.tooltip = `CG：共 ${list.length} 条未忽略审查项。点击打开侧栏。`;
  navBar.show();
}

async function runReviewWithProgress(context: vscode.ExtensionContext): Promise<void> {
  logCg('审查：runReviewWithProgress 已开始');
  setStatus('$(sync~spin) CG', '正在审查暂存区…');
  try {
    await ensureApiKeyConfigured(context);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    resetIdleCgStatus();
    setStatus('$(error) CG', msg);
    vscode.window.showErrorMessage(msg);
    return;
  }
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'CG 审查暂存区',
      cancellable: true,
    },
    async (progress, token) => {
      try {
        const { errorCount, warningCount } = await runStagedReview(context, token, progress);
        setStatus(
          errorCount ? `$(error) CG ${errorCount}E` : `$(pass) CG OK`,
          `错误 ${errorCount}，警告 ${warningCount}`
        );
        updateNavBadge();
        vscode.window.showInformationMessage(
          `审查完成：错误 ${errorCount}，警告 ${warningCount}。结果在资源管理器「CG 审查」中可集中浏览。`
        );
      } catch (e) {
        if (e instanceof vscode.CancellationError) {
          resetIdleCgStatus();
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        setStatus('$(error) CG', msg);
        vscode.window.showErrorMessage(`CG 审查失败：${msg}`);
      }
    }
  );
}

async function pickWorkspaceFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) {
    vscode.window.showErrorMessage('请先打开工作区文件夹');
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0];
  }
  const pick = await vscode.window.showQuickPick(
    folders.map((f) => ({ label: f.name, description: f.uri.fsPath, folder: f })),
    { placeHolder: '选择要清洗 .cgrules 的工作区根目录' }
  );
  return pick?.folder;
}

async function runCgRulesSanitize(): Promise<void> {
  const folder = await pickWorkspaceFolder();
  if (!folder) {
    return;
  }
  const settings = readCgAiSettings();
  const seen = new Set<string>();
  const uris: vscode.Uri[] = [];
  for (const pattern of ['**/.cgrules/**/*.md', '**/.cgrules/**/*.markdown']) {
    const found = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder.uri, pattern),
      '**/node_modules/**',
      500
    );
    for (const u of found) {
      if (!seen.has(u.fsPath)) {
        seen.add(u.fsPath);
        uris.push(u);
      }
    }
  }
  const wsPath = folder.uri.fsPath;
  const targets = uris.filter((u) => {
    const rel = path.relative(wsPath, u.fsPath).replace(/\\/g, '/');
    return isCgRulesWorkspaceRelative(rel);
  });
  if (!targets.length) {
    vscode.window.showWarningMessage('未找到 `.cgrules/` 下的 .md / .markdown 文件，请先创建规则目录。');
    return;
  }
  const ok = await vscode.window.showWarningMessage(
    [
      `即将就地覆盖 ${targets.length} 个规则文件（规范化空白、去掉 HTML 注释、必要时插入「### （CG 文档续 N）」小节标题）。`,
      '建议先 Git 提交或备份。可用 Ctrl+Z 在编辑器中逐文件撤销。',
    ].join(''),
    { modal: true },
    '执行清洗',
    '取消'
  );
  if (ok !== '执行清洗') {
    return;
  }
  let changed = 0;
  let unchanged = 0;
  let skipped = 0;
  let totalCharsSaved = 0;
  let totalSoftHeadings = 0;
  let strippedAnyHtml = false;
  for (const uri of targets) {
    const rel = path.relative(wsPath, uri.fsPath).replace(/\\/g, '/');
    const read = await readWorkspaceUtf8(uri);
    if (!read.ok) {
      skipped += 1;
      const hint =
        read.reason === 'too_large'
          ? `超过约 48MB 安全读取上限（${read.detail ?? ''}），请拆分为多个较小 Markdown 后再清洗。`
          : (read.detail ?? '读取失败');
      void vscode.window.showWarningMessage(`已跳过 \`${rel}\`：${hint}`);
      continue;
    }
    const original = read.text;
    const { text: next, stats } = sanitizeCgRulesMarkdown(
      original,
      settings.cgrulesSanitizeMaxParagraphChars
    );
    if (next === original) {
      unchanged += 1;
      continue;
    }
    try {
      await writeWorkspaceUtf8(uri, next);
    } catch (e) {
      skipped += 1;
      const msg = e instanceof Error ? e.message : String(e);
      void vscode.window.showWarningMessage(`写入失败 \`${rel}\`：${msg}`);
      continue;
    }
    changed += 1;
    totalCharsSaved += stats.charsSaved;
    totalSoftHeadings += stats.softHeadingsInserted;
    if (stats.htmlCommentsStripped) {
      strippedAnyHtml = true;
    }
  }
  const parts = [`已处理 ${targets.length} 个文件：改写 ${changed}，未变化 ${unchanged}`];
  if (skipped > 0) {
    parts.push(`跳过 ${skipped}`);
  }
  if (totalCharsSaved > 0) {
    parts.push(`约节省 ${totalCharsSaved} 字符`);
  }
  if (totalSoftHeadings > 0) {
    parts.push(`插入软小节 ${totalSoftHeadings} 处`);
  }
  if (strippedAnyHtml) {
    parts.push('已去除部分 HTML 注释');
  }
  vscode.window.showInformationMessage(parts.join('；'));
}

export function activate(context: vscode.ExtensionContext): void {
  cgLog = vscode.window.createOutputChannel('CG Reviewer');
  context.subscriptions.push(cgLog);
  logCg('activate() 开始');

  try {
    feedback = new ReviewFeedbackController(() => {
      issuesExplorer?.refresh();
      updateNavBadge();
    });
    issuesExplorer = new CgAiIssueExplorer(feedback);
    context.subscriptions.push(feedback);
    context.subscriptions.push(issuesExplorer);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const stack = e instanceof Error ? e.stack : '';
    logCg(`activate 初始化失败: ${msg}${stack ? '\n' + stack : ''}`);
    void vscode.window.showErrorMessage(`CG Reviewer 初始化失败（审查不可用）：${msg}`);
    return;
  }

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'cgAiReviewer.review';
  setStatus(CG_STATUS_IDLE.text, CG_STATUS_IDLE.tooltip);
  statusBar.show();
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    vscode.commands.registerCommand('cgAiReviewer.review', async () => {
      logCg('命令 cgAiReviewer.review 已触发');
      try {
        await runReviewWithProgress(context);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        logCg(`审查未捕获异常: ${msg}`);
        resetIdleCgStatus();
        void vscode.window.showErrorMessage(`CG 审查异常：${msg}`);
      }
    })
  );

  navBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  navBar.command = 'cgAiReviewer.focusIssuesView';
  navBar.hide();
  context.subscriptions.push(navBar);

  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri(uri: vscode.Uri): vscode.ProviderResult<void> {
        const pathSeg = uri.path.replace(/^\//, '');
        if (pathSeg !== 'review') {
          return;
        }
        logCg(`URI 唤醒审查: ${uri.toString()}`);
        void runReviewWithProgress(context).catch((e) => {
          const msg = e instanceof Error ? e.message : String(e);
          logCg(`URI 审查失败: ${msg}`);
          void vscode.window.showErrorMessage(`CG 审查失败：${msg}`);
        });
      },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('cgAiReviewer.setApiKey', async () => {
      const key = await vscode.window.showInputBox({
        title: 'CG Reviewer API Key',
        prompt: '密钥将保存在本机 SecretStorage，不会写入 settings.json；留空并确定可清除已保存的密钥',
        password: true,
        ignoreFocusOut: true,
      });
      if (key === undefined) {
        return;
      }
      if (key === '') {
        await context.secrets.delete(SECRET_API_KEY);
        vscode.window.showInformationMessage('已清除 CG API Key');
        return;
      }
      const normalized = normalizeApiKeyInput(key);
      if (!normalized) {
        vscode.window.showWarningMessage('密钥在去除空白后为空，未保存');
        return;
      }
      await context.secrets.store(SECRET_API_KEY, normalized);
      vscode.window.showInformationMessage('CG API Key 已安全保存');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('cgAiReviewer.sanitizeCgrules', async () => {
      try {
        await runCgRulesSanitize();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        vscode.window.showErrorMessage(`清洗 .cgrules 失败：${msg}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('cgAiReviewer.clearReview', () => {
      feedback.clear();
      vscode.window.showInformationMessage('已清除审查线程与诊断');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('cgAiReviewer.goToIssue', async (id?: unknown) => {
      if (typeof id !== 'string' || !id) {
        return;
      }
      await feedback.goToIssue(id);
      issuesExplorer.refresh();
      updateNavBadge();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('cgAiReviewer.dismissIssue', () => {
      const sel = issuesExplorer.treeView.selection;
      const node = sel[0];
      if (node && typeof node === 'object' && 'k' in node && (node as { k: string }).k === 'issue') {
        const row = (node as { k: 'issue'; row: { id: string } }).row;
        feedback.dismissIssue(row.id);
        issuesExplorer.refresh();
        updateNavBadge();
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('cgAiReviewer.focusIssuesView', async () => {
      await vscode.commands.executeCommand('workbench.view.explorer');
      issuesExplorer.refresh();
    })
  );

  logCg('activate() 完成（命令已注册）');
}

export function deactivate(): void {}
