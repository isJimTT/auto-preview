/**
 * 将 `.cgrules/` 下 Markdown 规范化为更利于本扩展「按 ##/### 分章 + 分批注入」的形态，
 * 并压缩无效空白以节省 token（纯本地规则，不调模型）。
 */

const DEFAULT_MAX_PARAGRAPH = 3600;

type FenceChunk = { kind: 'prose' | 'fence'; text: string };

function splitByCodeFences(source: string): FenceChunk[] {
  const out: FenceChunk[] = [];
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('```', i)) {
      const close = source.indexOf('```', i + 3);
      if (close < 0) {
        out.push({ kind: 'prose', text: source.slice(i) });
        break;
      }
      out.push({ kind: 'fence', text: source.slice(i, close + 3) });
      i = close + 3;
      continue;
    }
    const next = source.indexOf('```', i);
    const end = next < 0 ? source.length : next;
    if (end > i) {
      out.push({ kind: 'prose', text: source.slice(i, end) });
    }
    i = end < 0 ? source.length : end;
  }
  return out;
}

function trimTrailingSpacesPerLine(s: string): string {
  return s
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, ''))
    .join('\n');
}

function sanitizeFenceBlock(block: string): string {
  return trimTrailingSpacesPerLine(block).replace(/\n{4,}/g, '\n\n\n');
}

/** 去掉 HTML 注释；规范 ATX 标题 `#` 后空格；非表格行内连续空格折叠；行尾空白清理。 */
function sanitizeProseMarkdown(prose: string): string {
  let s = prose.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/^(\#{1,6})([^\s#])/gm, '$1 $2');
  const lines = s.split('\n');
  const out = lines.map((line) => {
    const trimmedEnd = line.replace(/[ \t]+$/g, '');
    if (/^\s*\|/.test(trimmedEnd)) {
      return trimmedEnd;
    }
    const m = /^(\s*)/.exec(trimmedEnd);
    const indent = m ? m[1] : '';
    const rest = trimmedEnd.slice(indent.length);
    const collapsed = rest.replace(/[ \t]{2,}/g, ' ');
    return indent + collapsed;
  });
  s = out.join('\n');
  return s.replace(/\n{3,}/g, '\n\n');
}

/**
 * 对无 `##`/`###` 的超大连续段落做软拆分，插入 `###` 小节，便于扩展按章节打包与相关度排序。
 */
function insertSoftHeadingBreaks(
  prose: string,
  maxParagraphChars: number
): { text: string; inserted: number } {
  const blocks = prose.split(/\n\n+/);
  const rebuilt: string[] = [];
  let synthetic = 0;
  for (const raw of blocks) {
    const block = raw;
    if (!block.trim() || block.trimStart().startsWith('```')) {
      rebuilt.push(block);
      continue;
    }
    if (block.length <= maxParagraphChars) {
      rebuilt.push(block);
      continue;
    }
    const hasMdHeading = /(^|\n)#{2,6}\s/m.test(block);
    if (hasMdHeading) {
      rebuilt.push(block);
      continue;
    }
    let start = 0;
    while (start < block.length) {
      const endBudget = start + maxParagraphChars;
      if (endBudget >= block.length) {
        rebuilt.push(block.slice(start));
        break;
      }
      let cut = endBudget;
      const slice = block.slice(start, endBudget);
      const lastZh = slice.lastIndexOf('。');
      const lastEn = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('.\n'));
      const punct = Math.max(lastZh, lastEn);
      if (punct > maxParagraphChars * 0.45) {
        cut = start + punct + 1;
      } else {
        const nl = block.lastIndexOf('\n', endBudget);
        if (nl > start + 200) {
          cut = nl;
        }
      }
      if (cut <= start) {
        cut = Math.min(start + maxParagraphChars, block.length);
      }
      const piece = block.slice(start, cut).trimEnd();
      if (piece) {
        rebuilt.push(piece);
      }
      synthetic += 1;
      rebuilt.push(`### （CG 文档续 ${synthetic}）`);
      start = cut;
    }
  }
  return { text: rebuilt.join('\n\n'), inserted: synthetic };
}

export interface SanitizeStats {
  /** 清洗后相对原文减少的字符数（仅当变短时计入，否则为 0） */
  charsSaved: number;
  htmlCommentsStripped: boolean;
  softHeadingsInserted: number;
}

/**
 * 清洗整份 Markdown 文本（不含写盘）。
 */
export function sanitizeCgRulesMarkdown(source: string, maxParagraphChars = DEFAULT_MAX_PARAGRAPH): {
  text: string;
  stats: SanitizeStats;
} {
  const originalLen = source.length;
  let normalized = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hadHtmlComment = /<!--[\s\S]*?-->/.test(normalized);

  const chunks = splitByCodeFences(normalized);
  let softHeadingsInserted = 0;
  const parts = chunks.map((ch) => {
    if (ch.kind === 'fence') {
      return sanitizeFenceBlock(ch.text);
    }
    let p = sanitizeProseMarkdown(ch.text);
    const ins = insertSoftHeadingBreaks(p, maxParagraphChars);
    softHeadingsInserted += ins.inserted;
    return ins.text;
  });
  let text = parts.join('');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > 0) {
    text += '\n';
  }
  const charsSaved = Math.max(0, originalLen - text.length);
  return {
    text,
    stats: {
      charsSaved,
      htmlCommentsStripped: hadHtmlComment,
      softHeadingsInserted,
    },
  };
}
