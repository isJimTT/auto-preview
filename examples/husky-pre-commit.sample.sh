#!/usr/bin/env sh
# CG Reviewer — 在 pre-commit 中「唤醒」已打开的 VS Code / Cursor 执行审查（扩展须已安装）。
#
# 限制：终端里的 git commit 无法让扩展同步阻塞并返回结果；本脚本只负责把审查请求发给已运行的编辑器。
# 若需纯终端阻塞卡点，应使用独立 CLI 或 CI，而非本扩展。
#
# 用法（复制到 `.husky/pre-commit` 或 source 本文件）：
#   chmod +x examples/husky-pre-commit.sample.sh
# 环境变量：
#   CG_REVIEW_EXT_ID   扩展 ID，与 package.json 的 publisher.name 一致（本地开发常见为 local.cg-reviewr）
#   SKIP_CG_REVIEW=1 跳过

if [ "${SKIP_CG_REVIEW:-}" = "1" ]; then
  exit 0
fi

EXT_ID="${CG_REVIEW_EXT_ID:-local.cg-reviewr}"
URL_VSCODE="vscode://${EXT_ID}/review"
URL_INSIDERS="vscode-insiders://${EXT_ID}/review"

open_vscode_url() {
  _url="$1"
  case "$(uname -s)" in
    Darwin) open "$_url" 2>/dev/null && return 0 ;;
    MINGW*|MSYS*|CYGWIN*)
      cmd.exe /c start "" "$_url" 2>NUL && return 0
      ;;
    *)
      if command -v xdg-open >/dev/null 2>&1; then
        xdg-open "$_url" 2>/dev/null && return 0
      fi
      ;;
  esac
  return 1
}

if open_vscode_url "$URL_VSCODE"; then
  exit 0
fi
if open_vscode_url "$URL_INSIDERS"; then
  exit 0
fi

# Cursor 若注册 cursor:// 协议可取消下行注释并调整域名
# open_vscode_url "cursor://${EXT_ID}/review"

exit 0
