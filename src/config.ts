import * as vscode from 'vscode';

export const SECRET_API_KEY = 'cgAiReviewer.apiKey';

/**
 * 去除粘贴密钥时常见的首尾空白、BOM、整行 Bearer 前缀与误粘贴的换行。
 */
export function normalizeApiKeyInput(raw: string): string {
  let k = raw.replace(/^\uFEFF/, '').trim();
  const lower = k.toLowerCase();
  if (lower.startsWith('bearer ')) {
    k = k.slice(7).trim();
  }
  k = k.replace(/[\r\n\t]+/g, '').trim();
  return k;
}

const SECTION = 'cgAiReviewer';

export type AiProviderKind = 'openaiCompatible' | 'anthropic';

export interface CgAiSettings {
  provider: AiProviderKind;
  model: string;
  apiBaseUrl: string;
  maxTokens: number;
  businessRulesGlobs: string[];
  /** 工作区常驻业务词，辅助与整篇文档对齐 */
  businessRulesKeywords: string[];
  contextLines: number;
  maxRuleChars: number;
  /** 规则全文 + Hunk + 预留开销超过此值时自动拆成多轮 API，每轮带完整 Hunk、部分规则。 */
  reviewPayloadSoftBudgetChars: number;
  /** 多轮时每批业务规则（按 Markdown 章节打包）的最大字符数。 */
  businessRulesBatchChars: number;
  /** 多轮审查时并行发起的规则批次请求数（1=串行；遇 429 可降为 1–2）。 */
  reviewRuleBatchConcurrency: number;
  /** 单次调用模型（fetch）的最长等待时间（毫秒），含首字节延迟；大规则或多轮并行时建议 ≥600000。 */
  reviewHttpTimeoutMs: number;
  /** 「清洗 .cgrules」时，对无标题的超大段落插入软拆分的字符阈值。 */
  cgrulesSanitizeMaxParagraphChars: number;
  useJsonResponseFormat: boolean;
}

export function readCgAiSettings(): CgAiSettings {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    provider: c.get<AiProviderKind>('provider', 'openaiCompatible'),
    model: c.get<string>('model', 'gpt-4o-mini'),
    apiBaseUrl: c.get<string>('apiBaseUrl', 'https://api.openai.com/v1'),
    maxTokens: c.get<number>('maxTokens', 4096),
    businessRulesGlobs: c.get<string[]>('businessRulesGlobs', ['**/.cgrules/**']),
    businessRulesKeywords: c.get<string[]>('businessRulesKeywords', []),
    contextLines: c.get<number>('contextLines', 3),
    maxRuleChars: c.get<number>('maxRuleChars', 48000),
    reviewPayloadSoftBudgetChars: c.get<number>('reviewPayloadSoftBudgetChars', 88000),
    businessRulesBatchChars: c.get<number>('businessRulesBatchChars', 28000),
    reviewRuleBatchConcurrency: c.get<number>('reviewRuleBatchConcurrency', 6),
    reviewHttpTimeoutMs: (() => {
      const raw = c.get<number>('reviewHttpTimeoutMs', 600_000);
      const n = Number.isFinite(raw) ? raw : 600_000;
      return Math.min(1_800_000, Math.max(30_000, Math.floor(n)));
    })(),
    cgrulesSanitizeMaxParagraphChars: c.get<number>('cgrulesSanitizeMaxParagraphChars', 3600),
    useJsonResponseFormat: c.get<boolean>('useJsonResponseFormat', true),
  };
}
