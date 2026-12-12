#!/usr/bin/env bash
# 拉取双架构 ffmpeg 到 bin/：x86_64（Intel / Rosetta 回退）与 arm64（Apple Silicon 原生）。
#
# 用法：
#   ./scripts/fetch-ffmpeg.sh          # 两个都拉（缺失才拉，已有则跳过）
#   ./scripts/fetch-ffmpeg.sh --force  # 强制重下
#
# 为什么需要两份：x86_64 的 ffmpeg 在 M 系列机器上要经 Rosetta 转译，编码明显变慢；
# arm64 原生包只带原生那只，ffmpeg_bin.py 按 platform.machine() 选，谁的原生用谁。
#
# 源（国内直连可达，github.com 直连在这些机器上常被墙）：
#   x86_64 → evermeet.cx（官方 9.x 静态构建）
#   arm64  → npmmirror 的 ffmpeg-static 二进制镜像（GitHub eugeneware/ffmpeg-static 的镜像）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$ROOT/bin"
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1
mkdir -p "$BIN"

X64_URL="${X64_URL:-https://evermeet.cx/ffmpeg/getrelease/zip}"
ARM64_URL="${ARM64_URL:-https://cdn.npmmirror.com/binaries/ffmpeg-static/b6.0/ffmpeg-darwin-arm64}"

log() { printf '\033[36m[ffmpeg]\033[0m %s\n' "$*"; }

# 小工具：下载并显示进度与体积
fetch() {
  local url="$1" out="$2"
  log "下载 $(basename "$out") ← $url"
  curl -sSL --max-time 900 --retry 3 --retry-all-errors -o "$out" -w "  http=%{http_code} size=%{size_download}\n" "$url"
}

# ---------- x86_64 ----------
if [ ! -x "$BIN/ffmpeg" ] || [ "$FORCE" = "1" ]; then
  tmp="$(mktemp -d)"
  fetch "$X64_URL" "$tmp/ffmpeg.zip"
  ( cd "$tmp" && unzip -qo ffmpeg.zip ffmpeg )
  mv "$tmp/ffmpeg" "$BIN/ffmpeg"
  chmod +x "$BIN/ffmpeg"
  rm -rf "$tmp"
else
  log "跳过 bin/ffmpeg（已存在）"
fi

# ---------- arm64 ----------
if [ ! -x "$BIN/ffmpeg-arm64" ] || [ "$FORCE" = "1" ]; then
  fetch "$ARM64_URL" "$BIN/ffmpeg-arm64"
  chmod +x "$BIN/ffmpeg-arm64"
else
  log "跳过 bin/ffmpeg-arm64（已存在）"
fi

# ---------- 校验 + 签名 ----------
for f in ffmpeg ffmpeg-arm64; do
  [ -f "$BIN/$f" ] || { log "缺少 $f"; continue; }
  arch="$(file -b "$BIN/$f" | sed -n 's/.*Mach-O 64-bit executable //p;s/.*Mach-O 64-bit .*//p')"
  # arm64 二进制必须签名，否则 Apple Silicon 上执行会被 SIGKILL
  xattr -c "$BIN/$f" 2>/dev/null || true
  codesign --force --sign - "$BIN/$f" >/dev/null
  printf '  %-14s %-10s %s\n' "$f" "$arch" "$("$BIN/$f" -version 2>&1 | head -1 || true)"
done

# 结构断言：不许拿 x86_64 冒充 arm64
if file "$BIN/ffmpeg-arm64" | grep -q x86_64; then
  printf '\033[31m[error]\033[0m bin/ffmpeg-arm64 不是 arm64（可能源地址返回了错误内容）\n' >&2
  exit 1
fi
log "完成。ffmpeg_bin.py 会按 CPU 架构自动选用。"
