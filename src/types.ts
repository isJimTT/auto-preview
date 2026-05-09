export type ReviewSeverity = 'error' | 'warning';

export interface ReviewIssue {
  filePath: string;
  line: number;
  severity: ReviewSeverity;
  comment: string;
}

export interface StagedHunkSnippet {
  /** 工作区相对路径（统一使用 /） */
  filePath: string;
  /** 修改后（暂存区 / 新文件）侧用于挂载评论的锚点行号，1-based */
  anchorLineNew: number;
  /** 发给模型的精简片段（含上下文） */
  snippet: string;
}

export interface CgRulesBundle {
  text: string;
  sources: string[];
}

export interface SkippedFinding {
  filePath: string;
  reason: string;
}

export interface ApplyIssuesSummary {
  appliedCount: number;
  skipped: SkippedFinding[];
}
