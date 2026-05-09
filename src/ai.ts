import * as vscode from 'vscode';
import type { ReviewIssue } from './types';
import type { CgAiSettings } from './config';
import { SECRET_API_KEY, normalizeApiKeyInput } from './config';

/**
 * 将模型返回的相对路径规范为仓库根下的 POSIX 相对形式（与 `resolveTargetUri` 语义一致），
 * 避免 `.env` / `./.env` / `foo//bar` 等变体在去重与分桶时被当成不同文件。
 */
export function normalizeReviewRelativePath(p: string): string {
  let s = p.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  while (s.startsWith('./')) {
    s = s.slice(2);
  }
  return s.replace(/\/+/g, '/');
}

export interface AiProvider {
  reviewJson(params: {
    system: string;
    user: string;
    cancellationToken: vscode.CancellationToken;
    secrets: vscode.SecretStorage;
  }): Promise<ReviewIssue[]>;
}

function stripJsonFence(raw: string): string {
  const t = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/im.exec(t);
  if (fence) {
    return fence[1].trim();
  }
  return t;
}

/** 去掉 JSON 风格里数组/对象尾部的多余逗号（常见于模型输出） */
function stripTrailingCommas(s: string): string {
  let prev = '';
  let out = s;
  while (out !== prev) {
    prev = out;
    out = out.replace(/,(\s*[}\]])/g, '$1');
  }
  return out;
}

/**
 * 从首个 `{` 起做括号深度匹配，忽略字符串内的括号。
 * 用于模型在 JSON 前后夹杂说明文字时截取对象。
 */
function extractFirstBalancedObject(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (c === '\\') {
        escape = true;
        continue;
      }
      if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return undefined;
}

/**
 * 截取 `"issues": [...]` 中平衡的数组片段（字符串感知）。
 */
function extractIssuesArraySegment(objText: string): string | undefined {
  const m = /"issues"\s*:\s*\[/i.exec(objText);
  if (!m) {
    return undefined;
  }
  const arrStart = m.index + m[0].length - 1;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = arrStart; i < objText.length; i++) {
    const c = objText[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (c === '\\') {
        escape = true;
        continue;
      }
      if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === '[') {
      depth++;
    } else if (c === ']') {
      depth--;
      if (depth === 0) {
        return objText.slice(arrStart, i + 1);
      }
    }
  }
  return undefined;
}

function tryJsonParseIssues(text: string): ReviewIssue[] | undefined {
  const attempts: string[] = [];
  const cleaned = stripJsonFence(text.trim());
  attempts.push(cleaned);
  const obj = extractFirstBalancedObject(cleaned);
  if (obj && obj !== cleaned) {
    attempts.push(obj);
  }
  if (obj) {
    attempts.push(stripTrailingCommas(obj));
  }
  const unique = [...new Set(attempts.filter(Boolean))];
  for (const slice of unique) {
    try {
      const parsed = JSON.parse(slice) as unknown;
      if (Array.isArray(parsed)) {
        return parseIssuesArray(parsed);
      }
      if (parsed && typeof parsed === 'object') {
        const issues = (parsed as { issues?: unknown }).issues;
        if (Array.isArray(issues)) {
          return parseIssuesArray(issues);
        }
      }
    } catch {
      /* 继续尝试下一种切片 */
    }
  }
  if (obj) {
    const arrSeg = extractIssuesArraySegment(obj);
    if (arrSeg) {
      const repaired = stripTrailingCommas(arrSeg);
      try {
        const arr = JSON.parse(repaired) as unknown;
        if (Array.isArray(arr)) {
          return parseIssuesArray(arr);
        }
      } catch {
        /* fallthrough */
      }
    }
  }
  return undefined;
}

function parseIssuesArray(data: unknown): ReviewIssue[] {
  if (!Array.isArray(data)) {
    throw new Error('issues 不是数组');
  }
  const out: ReviewIssue[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const o = item as Record<string, unknown>;
    const filePath = String(o.filePath ?? '');
    const line = Number(o.line);
    const severity = o.severity === 'error' || o.severity === 'warning' ? o.severity : 'warning';
    const comment = String(o.comment ?? '');
    if (!filePath || !Number.isFinite(line) || line < 1 || !comment) {
      continue;
    }
    out.push({
      filePath: normalizeReviewRelativePath(filePath),
      line: Math.floor(line),
      severity,
      comment,
    });
  }
  return out;
}

/** 合并多轮审查返回的 issues：去重相同 filePath+line+comment，同键保留 severity 更严的一条。 */
export function mergeReviewIssues(batches: ReviewIssue[][]): ReviewIssue[] {
  const map = new Map<string, ReviewIssue>();
  for (const batch of batches) {
    for (const i of batch) {
      const k = `${normalizeReviewRelativePath(i.filePath)}\0${i.line}\0${i.comment.trim()}`;
      const prev = map.get(k);
      if (!prev) {
        map.set(k, i);
        continue;
      }
      if (i.severity === 'error' && prev.severity !== 'error') {
        map.set(k, i);
      }
    }
  }
  return [...map.values()].sort(
    (a, b) =>
      normalizeReviewRelativePath(a.filePath).localeCompare(normalizeReviewRelativePath(b.filePath)) ||
      a.line - b.line ||
      a.comment.localeCompare(b.comment)
  );
}

/**
 * 同一 filePath + line 只保留一条：优先 error；同严重度时保留 comment 更长的一条（减少模型对同一行的重复评论）。
 */
export function dedupeIssuesByFileLine(issues: ReviewIssue[]): ReviewIssue[] {
  const map = new Map<string, ReviewIssue>();
  for (const i of issues) {
    const k = `${normalizeReviewRelativePath(i.filePath)}::${i.line}`;
    const prev = map.get(k);
    if (!prev) {
      map.set(k, i);
      continue;
    }
    const newIsError = i.severity === 'error';
    const prevIsError = prev.severity === 'error';
    if (newIsError && !prevIsError) {
      map.set(k, i);
      continue;
    }
    if (!newIsError && prevIsError) {
      continue;
    }
    if (i.comment.trim().length > prev.comment.trim().length) {
      map.set(k, i);
    }
  }
  return [...map.values()].sort(
    (a, b) =>
      normalizeReviewRelativePath(a.filePath).localeCompare(normalizeReviewRelativePath(b.filePath)) ||
      a.line - b.line ||
      a.comment.localeCompare(b.comment)
  );
}

export function normalizeIssuesFromModelText(content: string): ReviewIssue[] {
  const ok = tryJsonParseIssues(content);
  if (ok !== undefined) {
    return ok;
  }
  const head = stripJsonFence(content).slice(0, 220).replace(/\s+/g, ' ');
  throw new Error(
    `模型返回的 JSON 无法解析（常见原因：comment 内含有未转义的英文双引号 " 或夹杂非 JSON 文本）。片段：${head}…`
  );
}

/** 从 SecretStorage 读取已保存的 API Key（已规范化）。 */
export async function readStoredApiKey(secrets: vscode.SecretStorage): Promise<string | undefined> {
  const raw = await secrets.get(SECRET_API_KEY);
  if (!raw) {
    return undefined;
  }
  const k = normalizeApiKeyInput(raw);
  return k.length > 0 ? k : undefined;
}

function formatProviderHttpError(providerLabel: string, status: number, body: string): Error {
  const snippet = body.replace(/\s+/g, ' ').slice(0, 400);
  if (status === 401) {
    return new Error(
      `${providerLabel} 鉴权失败（401）：密钥无效或与当前「API Base URL」不匹配。请核对服务商控制台中的密钥，用命令「CG: 设置 API Key」重新保存（已自动去除首尾空格与换行）。` +
        (snippet ? ` 详情：${snippet}` : '')
    );
  }
  return new Error(`${providerLabel} 错误 ${status}: ${snippet}`);
}

/** 单次模型 HTTP 超时（毫秒）由设置 `reviewHttpTimeoutMs` 控制，此处仅作 interpret 文案用。 */
function interpretModelFetchFailure(
  e: unknown,
  token: vscode.CancellationToken,
  apiLabel: string,
  timeoutMs: number
): never {
  const abort = e instanceof Error && e.name === 'AbortError';
  if (abort && token.isCancellationRequested) {
    throw new vscode.CancellationError();
  }
  if (abort) {
    const sec = Math.round(timeoutMs / 1000);
    throw new Error(
      `${apiLabel}：请求在 ${sec}s 内未完成（超时或网络中断）。可在设置中调大 cgAiReviewer.reviewHttpTimeoutMs（最大约 ${Math.round(1_800_000 / 1000)}s），并检查 API Base URL、系统代理与密钥。`
    );
  }
  throw e instanceof Error ? e : new Error(String(e));
}

class OpenAiCompatibleProvider implements AiProvider {
  constructor(private readonly settings: CgAiSettings) {}

  async reviewJson(params: {
    system: string;
    user: string;
    cancellationToken: vscode.CancellationToken;
    secrets: vscode.SecretStorage;
  }): Promise<ReviewIssue[]> {
    const apiKey = await readStoredApiKey(params.secrets);
    if (!apiKey) {
      throw new Error('未配置 API Key：请运行命令「CG: 设置 API Key」');
    }
    const base = this.settings.apiBaseUrl.replace(/\/$/, '');
    const url = `${base}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.settings.model,
      max_tokens: this.settings.maxTokens,
      temperature: 0.15,
      messages: [
        { role: 'system', content: params.system },
        { role: 'user', content: params.user },
      ],
    };
    if (this.settings.useJsonResponseFormat) {
      body.response_format = { type: 'json_object' };
    }
    const timeoutMs = this.settings.reviewHttpTimeoutMs;
    const ac = new AbortController();
    const sub = params.cancellationToken.onCancellationRequested(() => ac.abort());
    const timeoutId = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw formatProviderHttpError('OpenAI 兼容 API', res.status, errText);
      }
      const json = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      const content = json.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('模型返回空内容');
      }
      return normalizeIssuesFromModelText(content);
    } catch (e) {
      interpretModelFetchFailure(e, params.cancellationToken, 'OpenAI 兼容 API', timeoutMs);
    } finally {
      clearTimeout(timeoutId);
      sub.dispose();
    }
  }
}

class AnthropicProvider implements AiProvider {
  constructor(private readonly settings: CgAiSettings) {}

  async reviewJson(params: {
    system: string;
    user: string;
    cancellationToken: vscode.CancellationToken;
    secrets: vscode.SecretStorage;
  }): Promise<ReviewIssue[]> {
    const apiKey = await readStoredApiKey(params.secrets);
    if (!apiKey) {
      throw new Error('未配置 API Key：请运行命令「CG: 设置 API Key」');
    }
    const base = this.settings.apiBaseUrl.replace(/\/$/, '');
    const url = `${base}/messages`;
    const body = {
      model: this.settings.model,
      max_tokens: Math.min(this.settings.maxTokens, 8192),
      temperature: 0.15,
      system: params.system,
      messages: [{ role: 'user', content: params.user }],
    };
    const timeoutMs = this.settings.reviewHttpTimeoutMs;
    const ac = new AbortController();
    const sub = params.cancellationToken.onCancellationRequested(() => ac.abort());
    const timeoutId = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw formatProviderHttpError('Anthropic API', res.status, errText);
      }
      const json = (await res.json()) as {
        content?: { type: string; text?: string }[];
      };
      const text = json.content?.map((c) => (c.type === 'text' ? c.text ?? '' : '')).join('') ?? '';
      return normalizeIssuesFromModelText(text);
    } catch (e) {
      interpretModelFetchFailure(e, params.cancellationToken, 'Anthropic API', timeoutMs);
    } finally {
      clearTimeout(timeoutId);
      sub.dispose();
    }
  }
}

export function createAiProvider(settings: CgAiSettings): AiProvider {
  if (settings.provider === 'anthropic') {
    return new AnthropicProvider(settings);
  }
  return new OpenAiCompatibleProvider(settings);
}

export function buildSystemPrompt(opts?: { ruleBatching?: boolean }): string {
  const lines = [
    '你是资深业务与代码审查助手。你将收到：业务规则摘要（仅来自工作区 **`.cgrules/`** 目录下的文件）、以及暂存区每个 Hunk 的精简片段（含行号锚点说明）。',
    '业务规则文档多为「全工程」说明：审查时既要对照本次 Hunk 的直接改动，也要依据文档判断对其它模块、上下游流程、数据与权限边界是否存在间接影响或隐性约束；不得脱离文档仅凭局部代码下结论。',
    '若文档未涉及或与本次改动无合理关联，则不要臆造「跨模块影响」；若文档明确存在全局/跨域要求，则必须在审查意见中体现。',
    '请只依据「已提供的业务规则摘要」与「本次暂存区实际改动」指出问题；不要臆测未展示在上下文中的代码。',
    '输出必须是 JSON 对象，且仅包含键 issues，其值为数组。数组元素结构为：',
    '{ "filePath": "相对仓库根路径", "line": 25, "severity": "error" | "warning", "comment": "说明文字" }',
    'comment 必须是合法 JSON 字符串：内部的英文双引号 " 必须写成 \\"，换行写成 \\n，否则会导致解析失败。',
    'severity=error 表示违反关键业务规则或高风险问题；warning 为建议改进。',
    'filePath 与 line 必须对应「修改后的新文件」中可定位的位置；若无法确定行号，不要编造，可省略该项或降低为 warning 并说明原因。',
    '对同一 **filePath** 与同一 **line**，issues 中至多出现一条：若多个判断指向同一处改动，请合并为一条 comment（可分句），禁止为同一行输出多条占位。',
    '不要输出 Markdown 代码围栏，只输出 JSON。',
  ];
  if (opts?.ruleBatching) {
    lines.splice(
      4,
      0,
      '若用户说明当前为「业务规则分批」中的某一批：你只结合本批规则与给出的 Hunk 作答；其它规则段落在其它批次中审查。若本批规则与本次改动无明显关联，可返回 issues 为空数组。'
    );
  }
  return lines.join('\n');
}

export function buildUserPrompt(parts: {
  rules: string;
  hunks: string;
  /** 多轮时：第几批 / 共几批（从 1 起计） */
  batchIndex?: number;
  batchTotal?: number;
}): string {
  const batching =
    parts.batchTotal !== undefined &&
    parts.batchTotal > 1 &&
    parts.batchIndex !== undefined &&
    parts.batchIndex >= 1;
  const batchHead = batching
    ? `**分批审查**：当前为业务规则第 **${parts.batchIndex}/${parts.batchTotal}** 批；各批共用下方**同一套**暂存区 Hunk。未出现在本批的其它规则在其它批次中审查；扩展会在本地合并各轮 issues。\n\n`
    : '';
  return [
    batchHead,
    '## 业务规则（来自工作区 `.cgrules/` 目录下文件；由扩展按 Glob 读取并按 Markdown 章节排序/分批）',
    parts.rules,
    '',
    '## 暂存区 Hunk（含上下文）',
    parts.hunks,
    '',
    '若规则正文前列出「弱信号词」，表示扩展已根据本次改动路径与 Diff 片段做过粗筛，便于你优先阅读相关段落；全局与跨模块结论仍须以业务规则正文为准。',
    '若规则中出现形如「### （CG 文档续 N）」的标题，为扩展「清洗 .cgrules」时插入的机械分段，仅用于分块与检索，并非独立业务条款，请与前后文一并理解。',
    '同一逻辑行不要拆成多条 issue；若有多点说明，请写在同一条的 comment 内。',
    '请返回 JSON：{"issues":[...]}，且 comment 中双引号必须转义为 \\" 。',
  ].join('\n');
}
