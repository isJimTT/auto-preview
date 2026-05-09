import parseDiff = require('parse-diff');
import * as path from 'path';
import type { StagedHunkSnippet } from './types';

const FALLBACK_SNIPPET_MAX = 16000;

function resolveDiffPath(file: parseDiff.File): string | undefined {
  const p = file.to && file.to !== '/dev/null' ? file.to : file.from;
  if (!p || p === '/dev/null') {
    return undefined;
  }
  return p.replace(/\\/g, '/');
}

function mergeIntervals(intervals: [number, number][]): [number, number][] {
  if (!intervals.length) {
    return [];
  }
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  let [cs, ce] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= ce + 1) {
      ce = Math.max(ce, e);
    } else {
      out.push([cs, ce]);
      cs = s;
      ce = e;
    }
  }
  out.push([cs, ce]);
  return out;
}

function buildWindowsFromChunk(chunk: parseDiff.Chunk, contextLines: number): [number, number][] {
  const changes = chunk.changes;
  if (!changes.length) {
    return [];
  }
  const intervals: [number, number][] = [];
  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i];
    if (ch.type === 'add' || ch.type === 'del') {
      intervals.push([
        Math.max(0, i - contextLines),
        Math.min(changes.length - 1, i + contextLines),
      ]);
    }
  }
  if (!intervals.length) {
    return [[0, changes.length - 1]];
  }
  return mergeIntervals(intervals);
}

function firstAddedLine(chunk: parseDiff.Chunk): number | undefined {
  for (const ch of chunk.changes) {
    if (ch.type === 'add') {
      return ch.ln;
    }
  }
  return undefined;
}

function renderWindow(changes: parseDiff.Change[], start: number, end: number): string {
  const lines: string[] = [];
  for (let i = start; i <= end; i++) {
    lines.push(changes[i].content);
  }
  return lines.join('\n');
}

/**
 * Git 二进制 / rename-only 等情况下 parse-diff 可能无 chunk，按 diff --git 块回退。
 * @param stagedFileHints 当无法从 diff 头解析路径时，用于占位（通常取 indexChanges 相对路径）
 */
function extractFallbackRawDiffBlocks(
  raw: string,
  maxPerBlock: number,
  stagedFileHints?: string[]
): StagedHunkSnippet[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  const blocks = trimmed
    .split(/(?=^diff --git )/m)
    .map((b) => b.trim())
    .filter(Boolean);
  const out: StagedHunkSnippet[] = [];

  const pathFromBlock = (block: string): string | undefined => {
    const quoted = block.match(/^diff --git\s+"a\/(.+?)"\s+"b\/(.+?)"/m);
    if (quoted) {
      return quoted[2].replace(/\\/g, '/');
    }
    const gitLine = block.match(/^diff --git a\/(.+?) b\/(.+?)(?:\s|$)/m);
    if (gitLine) {
      let right = gitLine[2].trim();
      if ((right.startsWith('"') && right.endsWith('"')) || (right.startsWith("'") && right.endsWith("'"))) {
        right = right.slice(1, -1);
      }
      return right.replace(/\\/g, '/');
    }
    const plus = block.match(/^\+\+\+ b\/(.+?)\s*$/m);
    if (plus) {
      let p = plus[1].trim();
      if (p === '/dev/null') {
        return undefined;
      }
      if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
        p = p.slice(1, -1);
      }
      return p.replace(/\\/g, '/');
    }
    return undefined;
  };

  for (const block of blocks) {
    const filePath = pathFromBlock(block);
    if (!filePath) {
      continue;
    }
    const note =
      /\bBinary files\b/i.test(block) || block.includes('GIT binary patch')
        ? '\n(说明：Git 将此文件标为二进制，无法展示逐行 diff，请结合路径与业务规则审查是否误提交密钥。)'
        : '';
    const body = block.length + note.length > maxPerBlock ? block.slice(0, maxPerBlock - 200) + '\n…(diff 已截断)' : block;
    out.push({
      filePath,
      anchorLineNew: 1,
      snippet: body + note,
    });
  }
  if (!out.length && trimmed.length > 0) {
    const hint = stagedFileHints?.find((h) => h.length > 0);
    const header = hint
      ? `（以下 diff 未能识别标准路径头；关联暂存文件: ${stagedFileHints?.join(', ') ?? hint}）\n\n`
      : '';
    out.push({
      filePath: hint ?? '_staged_diff_.txt',
      anchorLineNew: 1,
      snippet:
        header +
        trimmed.slice(0, Math.max(0, maxPerBlock - header.length)) +
        (trimmed.length + header.length > maxPerBlock
          ? '\n…(diff 已截断；未能识别 diff --git 路径头，仍请审查以上内容)'
          : ''),
    });
  }
  return out;
}

/**
 * 解析暂存区 unified diff，按 Hunk 裁剪上下文并给出新文件侧锚点行号。
 * 对「二进制 diff」等 parse-diff 无 hunk 的情况，回退为按文件块的原始 diff 片段。
 */
export function extractStagedSnippets(
  unifiedDiff: string,
  contextLines: number,
  stagedFileHints?: string[]
): StagedHunkSnippet[] {
  const files = parseDiff(unifiedDiff) as parseDiff.File[];
  const out: StagedHunkSnippet[] = [];

  for (const file of files) {
    const filePath = resolveDiffPath(file);
    if (!filePath) {
      continue;
    }
    for (const chunk of file.chunks) {
      const windows = buildWindowsFromChunk(chunk, contextLines);
      if (!windows.length) {
        continue;
      }
      const parts: string[] = [];
      parts.push(
        `@@ -${chunk.oldStart},${chunk.oldLines} +${chunk.newStart},${chunk.newLines} @@ (${path.basename(filePath)})`
      );
      for (const [s, e] of windows) {
        parts.push(renderWindow(chunk.changes, s, e));
      }
      const anchor = firstAddedLine(chunk) ?? chunk.newStart;
      out.push({
        filePath,
        anchorLineNew: anchor,
        snippet: parts.join('\n'),
      });
    }
  }

  if (out.length > 0) {
    return out;
  }
  return extractFallbackRawDiffBlocks(unifiedDiff, FALLBACK_SNIPPET_MAX, stagedFileHints);
}
