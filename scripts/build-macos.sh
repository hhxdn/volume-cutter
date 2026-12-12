#!/usr/bin/env bash
# 一键打包 macOS 三架构（x64 / arm64 / universal）+ ad-hoc 签名 + tar.xz 归档。
#
# 用法：
#   ./scripts/build-macos.sh all          # 三个都打（默认）
#   ./scripts/build-macos.sh arm64        # 只打 Apple Silicon 原生包
#   ./scripts/build-macos.sh x64 universal
#
# 环境变量：
#   APP_VERSION       版本号，默认 1.0.0
#   ELECTRON_MIRROR   Electron 下载镜像，默认 npmmirror（国内快）
#   SKIP_UNIVERSAL    =1 时跳过 universal（体积大、耗时长）
#
# 产物：
#   dist/音量剪辑器-darwin-x64/音量剪辑器.app
#   dist-arm64/音量剪辑器-darwin-arm64/音量剪辑器.app
#   dist-universal/音量剪辑器-darwin-universal/音量剪辑器.app
#   release/音量剪辑器-<ver>-macos-<arch>.tar.xz（+.sha256）
#
# 为什么必须自己签名：Apple Silicon 上未签名的 arm64 子进程（内置 ffmpeg）会被系统直接 kill，
# ad-hoc 签名（codesign -s -）不需要开发者证书，也能过这道检查。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="音量剪辑器"
VERSION="${APP_VERSION:-1.0.0}"
MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
OUT_ROOT="${OUT_ROOT:-$ROOT}"

log() { printf '\033[36m[build]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[warn]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

# 打包一个架构。$1=arch(x64|arm64|universal) $2=out 目录
pack() {
  local arch="$1" out="$2"
  local extra=()
  if [ "$arch" = "universal" ]; then
    # universal 拼接时，两个 slice 的 bin/ffmpeg 是字节相同的非 fat 二进制，
    # 不声明 x64ArchFiles 会被 @electron/universal 直接判定冲突并中断。
    extra=(--osx-universal.x64ArchFiles="Contents/Resources/app/bin/**")
  fi
  log "打包 $arch → $out"
  ELECTRON_MIRROR="$MIRROR" npx --yes electron-packager@17 "$ROOT" "$APP_NAME" \
    --platform=darwin --arch="$arch" --overwrite --out="$out" \
    --icon="$ROOT/build/icon.icns" \
    --app-bundle-id=com.hhxdn.volumecutter \
    --app-version="$VERSION" \
    ${extra[@]+"${extra[@]}"} \
    --ignore="/node_modules" --ignore="/samples" --ignore="/screenshots" \
    --ignore="/dist" --ignore="/dist-arm64" --ignore="/dist-universal" \
    --ignore="/release" --ignore="/启动.command" --ignore="/启动应用.command"
}

# 清掉不属于该包的跨架构 ffmpeg，省 40~80MB
prune_bin() {
  local app="$1" keep="$2"
  local bin="$app/Contents/Resources/app/bin"
  case "$keep" in
    arm64)
      # arm64 原生包只需要 ffmpeg-arm64；删掉 x86_64 那只
      [ -f "$bin/ffmpeg" ] && rm -f "$bin/ffmpeg"
      ;;
    x64)
      [ -f "$bin/ffmpeg-arm64" ] && rm -f "$bin/ffmpeg-arm64"
      ;;
    universal)
      : # 两只都留，由 ffmpeg_bin.py 按 platform.machine() 选
      ;;
    *) die "unknown keep arch: $keep" ;;
  esac
  ls -lh "$bin"
}

# ad-hoc 签名：先签可执行子二进制，再整体 --deep，最后严格校验
sign_app() {
  local app="$1"
  local f
  for f in "$app/Contents/Resources/app/bin/"*; do
    [ -f "$f" ] || continue
    xattr -c "$f" 2>/dev/null || true
    codesign --force --sign - "$f" >/dev/null
  done
  codesign --force --deep --sign - "$app" >/dev/null
  codesign --verify --deep --strict "$app"
  log "签名校验通过：$(basename "$app")"
  codesign -dv "$app" 2>&1 | sed -n 's/^Format=//p;s/^Signature=//p' | sed 's/^/  /'
}

# tar.xz 归档 + sha256。xz 比 dmg 小约 40%，是能塞进 Gitee 100MB 附件上限的形态
archive() {
  local app="$1" arch="$2"
  local dest="$ROOT/release/${APP_NAME}-${VERSION}-macos-${arch}.tar.xz"
  mkdir -p "$ROOT/release"
  rm -f "$dest" "$dest.sha256"
  tar -cJf "$dest" -C "$(dirname "$app")" "$(basename "$app")"
  (cd "$ROOT/release" && shasum -a 256 "$(basename "$dest")" > "$(basename "$dest").sha256")
  local bytes; bytes=$(stat -f %z "$dest")
  local mb; mb=$(awk -v b="$bytes" 'BEGIN{printf "%.1f", b/1048576}')
  log "归档 $mb MB  $(basename "$dest")"
  if [ "$bytes" -gt 104857600 ]; then
    warn "超过 100MB：Gitee 附件上限，发布时需分卷（publish-gitee.sh 会自动拆）"
  fi
}

build_one() {
  local arch="$1" outdir="$2"
  local app="$OUT_ROOT/$outdir/$APP_NAME-darwin-$arch/$APP_NAME.app"
  pack "$arch" "$OUT_ROOT/$outdir"
  [ -d "$app" ] || die "打包失败：$app 不存在"
  prune_bin "$app" "$arch"
  sign_app "$app"
  # 架构断言：主程序 slice 必须符合预期
  case "$arch" in
    x64)      file "$app/Contents/MacOS/$APP_NAME" | grep -q "x86_64" || die "x64 包架构不对" ;;
    arm64)    file "$app/Contents/MacOS/$APP_NAME" | grep -q "arm64" || die "arm64 包架构不对" ;;
    universal) file "$app/Contents/MacOS/$APP_NAME" | grep -q "universal binary with 2 architectures" || die "universal 包不是双架构" ;;
  esac
  archive "$app" "$arch"
  echo "$app" > "$OUT_ROOT/$outdir/.built_app_path"
}

case "${1:-all}" in
  all)       TARGETS=(x64 arm64 universal) ;;
  *)         TARGETS=("$@") ;;
esac
[ "${SKIP_UNIVERSAL:-0}" = "1" ] && TARGETS=("${TARGETS[@]/universal}")

cd "$ROOT"
for t in "${TARGETS[@]}"; do
  case "$t" in
    x64)       build_one x64 "dist" ;;
    arm64)     build_one arm64 "dist-arm64" ;;
    universal) build_one universal "dist-universal" ;;
    *) die "未知架构：${t}（只支持 x64 / arm64 / universal / all）" ;;
  esac
done

log "全部完成，产物清单："
ls -lh "$ROOT/release"/*.tar.xz 2>/dev/null
