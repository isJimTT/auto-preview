import * as vscode from 'vscode';
import * as path from 'path';
import type { CgRulesBundle, StagedHunkSnippet } from './types';
import type { CgAiSettings } from './config';
import { readWorkspaceUtf8 } from './workspaceFileUtf8';

const CODE_STOP = new Set(
  [
    'the',
    'and',
    'for',
    'not',
    'you',
    'all',
    'can',
    'her',
    'was',
    'one',
    'our',
    'out',
    'day',
    'get',
    'has',
    'him',
    'his',
    'how',
    'its',
    'let',
    'new',
    'now',
    'old',
    'see',
    'two',
    'way',
    'who',
    'boy',
    'did',
    'import',
    'export',
    'from',
    'const',
    'return',
    'function',
    'class',
    'extends',
    'interface',
    'type',
    'await',
    'async',
    'default',
    'null',
    'true',
    'false',
    'this',
    'void',
    'string',
    'number',
    'boolean',
    'undefined',
    'public',
    'private',
    'static',
    'readonly',
    'diff',
    'git',
    'index',
    'file',
    'path',
  ].map((s) => s.toLowerCase())
);

export type CgRulesDelivery =
  | { mode: 'single'; rulesText: string; hintLine: string; sources: string[] }
  | { mode: 'multi'; ruleBatches: string[]; hintLine: string; sources: string[] };

interface CgSection {
  rel: string;
  heading: string;
  body: string;
  score: number;
  formattedLen: number;
}

function tokenizePathSegments(filePath: string): string[] {
  const base = path.basename(filePath, path.extname(filePath));
  const dir = path.dirname(filePath);
  return [...dir.split(/[/\\]+/), base]
    .map((s) => s.toLowerCase())
    .filter((s) => s.length > 1);
}

function extractHintsFromSnippets(snippets: StagedHunkSnippet[], extra: string[]): string[] {
  const raw = snippets.map((s) => `${s.filePath}\n${s.snippet}`).join('\n');
  const tokens = raw.match(/[\u4e00-\u9fff]{2,}|[A-Za-z][A-Za-z0-9_]{2,}/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    const k = t.toLowerCase();
    if (k.length < 3 && !/[\u4e00-\u9fff]/.test(t)) {
      continue;
    }
    if (CODE_STOP.has(k)) {
      continue;
    }
    if (!seen.has(k)) {
      seen.add(k);
      out.push(t.length > 32 ? t.slice(0, 32) : t);
    }
    if (out.length >= 56) {
      break;
    }
  }
  for (const e of extra) {
    const s = e.trim();
    if (s.length < 2) {
      continue;
    }
    const k = s.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(s);
    }
  }
  return out;
}

function scoreRuleAgainstSignals(
  ruleText: string,
  ruleRel: string,
  touchedFiles: string[],
  hints: string[]
): number {
  const lower = ruleText.toLowerCase();
  const relLower = ruleRel.toLowerCase();
  let score = 0;

  for (const fp of touchedFiles) {
    for (const seg of tokenizePathSegments(fp)) {
      if (seg && lower.includes(seg)) {
        score += 2;
      }
      if (seg && relLower.includes(seg)) {
        score += 1;
      }
    }
    const zh = fp.match(/[\u4e00-\u9fff]+/g) ?? [];
    for (const w of zh) {
      if (lower.includes(w)) {
        score += 3;
      }
    }
  }

  for (const hint of hints) {
    const h = hint.trim();
    if (h.length < 2) {
      continue;
    }
    const hl = h.toLowerCase();
    if (lower.includes(hl)) {
      score += 2;
    }
    if (relLower.includes(hl)) {
      score += 1;
    }
  }

  return score;
}

export function isCgRulesWorkspaceRelative(rel: string): boolean {
  const n = rel.replace(/\\/g, '/');
  return n === '.cgrules' || n.startsWith('.cgrules/') || n.includes('/.cgrules/');
}

/** 将 Markdown 按 ## / ### 拆成章节，便于排序与分批（不在章节中间截断）。 */
function splitMarkdownSections(rel: string, fullText: string): { heading: string; body: string }[] {
  const lines = fullText.split('\n');
  const out: { heading: string; body: string }[] = [];
  let heading = '(文件前言)';
  const body: string[] = [];
  const flush = () => {
    const b = body.join('\n').trim();
    body.length = 0;
    out.push({ heading, body: b });
  };
  const isH = (s: string) => /^(#{2,3})\s+(.+)$/.exec(s);
  for (const line of lines) {
    const m = isH(line);
    if (m) {
      flush();
      heading = m[2].trim();
      continue;
    }
    body.push(line);
  }
  flush();
  return out.filter((s) => s.body.length > 0 || s.heading !== '(文件前言)');
}

function formatSectionBlock(rel: string, heading: string, body: string): string {
  return `\n\n--- ${rel} › ${heading} ---\n${body}\n`;
}

/** 将章节按 score 降序装入若干批，每批字符数不超过 maxChars；单章不跨批拆分。 */
function packSectionsIntoBatches(sections: CgSection[], maxChars: number): string[] {
  const sorted = [...sections].sort((a, b) => b.score - a.score);
  const batches: string[] = [];
  let cur = '';
  const pushCur = () => {
    if (cur.trim()) {
      batches.push(cur.trim());
    }
    cur = '';
  };
  for (const s of sorted) {
    const block = formatSectionBlock(s.rel, s.heading, s.body);
    if (block.length > maxChars) {
      pushCur();
      batches.push(block);
      continue;
    }
    if (cur.length + block.length > maxChars && cur.length > 0) {
      pushCur();
    }
    cur += block;
  }
  pushCur();
  return batches.length ? batches : [''];
}

function buildHintLine(hints: string[]): string {
  if (!hints.length) {
    return '';
  }
  return `\n（本次用于与业务文档对齐的弱信号词，来自改动路径/Hunk/配置：${hints.slice(0, 24).join('、')}${hints.length > 24 ? '…' : ''}）\n`;
}

async function sectionsFromRuleFile(
  u: vscode.Uri,
  ws: string | undefined,
  touchedFiles: string[],
  hints: string[]
): Promise<{ sections: CgSection[]; sources: string[] }> {
  const read = await readWorkspaceUtf8(u);
  if (!read.ok || !read.text.trim()) {
    return { sections: [], sources: [] };
  }
  const text = read.text;
  const rel = ws && u.fsPath.startsWith(ws) ? path.relative(ws, u.fsPath).replace(/\\/g, '/') : u.fsPath;
  if (!isCgRulesWorkspaceRelative(rel)) {
    return { sections: [], sources: [] };
  }
  const sources = [rel];
  const sections: CgSection[] = [];
  const parts = splitMarkdownSections(rel, text);
  if (!parts.length) {
    const score = scoreRuleAgainstSignals(text, rel, touchedFiles, hints);
    const body = text.trim();
    sections.push({
      rel,
      heading: '(全文)',
      body,
      score,
      formattedLen: formatSectionBlock(rel, '(全文)', body).length,
    });
    return { sections, sources };
  }
  for (const p of parts) {
    const blob = `${p.heading}\n${p.body}`;
    const score = scoreRuleAgainstSignals(blob, rel, touchedFiles, hints);
    sections.push({
      rel,
      heading: p.heading,
      body: p.body,
      score,
      formattedLen: formatSectionBlock(rel, p.heading, p.body).length,
    });
  }
  return { sections, sources };
}

async function collectCgSections(
  settings: CgAiSettings,
  touchedFiles: string[],
  snippets: StagedHunkSnippet[]
): Promise<{ sections: CgSection[]; sources: string[]; hints: string[] }> {
  const globs = settings.businessRulesGlobs.length ? settings.businessRulesGlobs : ['**/.cgrules/**'];
  const hints = extractHintsFromSnippets(snippets, settings.businessRulesKeywords);
  const globResults = await Promise.all(
    globs.map((g) => vscode.workspace.findFiles(g, '**/node_modules/**', 200))
  );
  const uris: vscode.Uri[] = [];
  for (const found of globResults) {
    uris.push(...found);
  }
  const unique = new Map<string, vscode.Uri>();
  for (const u of uris) {
    unique.set(u.fsPath, u);
  }
  const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const perFile = await Promise.all(
    [...unique.values()].map((u) => sectionsFromRuleFile(u, ws, touchedFiles, hints))
  );
  const sections = perFile.flatMap((p) => p.sections);
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const p of perFile) {
    for (const s of p.sources) {
      if (!seen.has(s)) {
        seen.add(s);
        sources.push(s);
      }
    }
  }
  return { sections, sources, hints };
}

/**
 * 准备注入模型的业务规则：在「单轮总预算」内用单段文本；超出则拆成多批（每批仍完整章节），供多轮 API 各带同一份 Diff。
 */
export async function prepareCgRulesDelivery(
  settings: CgAiSettings,
  touchedFiles: string[],
  snippets: StagedHunkSnippet[],
  hunksCharLength: number
): Promise<CgRulesDelivery> {
  const { sections, sources, hints } = await collectCgSections(settings, touchedFiles, snippets);
  const hintLine = buildHintLine(hints);
  const overhead = 4096;
  const totalRules = sections.reduce((n, s) => n + s.formattedLen, 0);
  const soft = settings.reviewPayloadSoftBudgetChars;
  const multiNeeded =
    totalRules + hunksCharLength + overhead > soft || totalRules > settings.maxRuleChars;

  if (!sections.length) {
    const empty =
      '未在 `.cgrules/` 下找到规则文件。请在仓库根目录创建 `.cgrules/` 并放入 Markdown；在设置中搜索 `cgAiReviewer` 可调整 Glob。';
    return { mode: 'single', rulesText: `（${empty}）`, hintLine, sources: [] };
  }

  if (!multiNeeded) {
    const sorted = [...sections].sort((a, b) => b.score - a.score);
    const buf = sorted.map((s) => formatSectionBlock(s.rel, s.heading, s.body)).join('');
    return { mode: 'single', rulesText: buf.trim(), hintLine, sources };
  }

  const batches = packSectionsIntoBatches(sections, Math.max(4000, settings.businessRulesBatchChars));
  return { mode: 'multi', ruleBatches: batches, hintLine, sources };
}

/** 合并全部规则批次为一段文本（供仅需字符串的场景；审查请用 prepareCgRulesDelivery + 多轮）。 */
export async function loadCgRulesBundle(
  settings: CgAiSettings,
  touchedFiles: string[],
  snippets: StagedHunkSnippet[]
): Promise<CgRulesBundle> {
  const delivery = await prepareCgRulesDelivery(settings, touchedFiles, snippets, 0);
  if (delivery.mode === 'single') {
    return {
      text: (delivery.hintLine + delivery.rulesText).trim(),
      sources: delivery.sources,
    };
  }
  const merged = delivery.ruleBatches.join('\n\n---【规则批次分隔】---\n\n');
  return {
    text: (delivery.hintLine + merged).trim(),
    sources: delivery.sources,
  };
}

/** 审查前硬性要求：工作区内至少存在一个 `.cgrules/` 下的文件。 */
export async function assertWorkspaceHasCgRules(repoRoot: vscode.Uri): Promise<void> {
  const folder = vscode.workspace.getWorkspaceFolder(repoRoot);
  const base = folder?.uri ?? repoRoot;
  const found = await vscode.workspace.findFiles(
    new vscode.RelativePattern(base, '**/.cgrules/**'),
    '**/node_modules/**',
    1
  );
  if (found.length === 0) {
    throw new Error(
      'CG Reviewer 要求仓库中必须存在 **`.cgrules/`** 下的业务规则文件（例如 `.cgrules/README.md`）。请先添加规则后再执行审查。'
    );
  }
}
