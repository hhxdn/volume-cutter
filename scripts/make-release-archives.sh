#!/usr/bin/env bash
# 对已经打好的 .app 重新做发行归档：tar.xz + sha256 +（超 100MB 时）分卷 + 可选 dmg。
#
# 用法：
#   ./scripts/make-release-archives.sh                 # 归档 dist / dist-arm64 / dist-universal 里已有的 .app
#   ./scripts/make-release-archives.sh --dmg           # 额外生成 dmg（本机安装用，体积大，不能传 Gitee）
#   ./scripts/make-release-archives.sh --verify-only   # 只校验 release/ 里已有的包
#
# 为什么发行用 tar.xz 而不是 dmg：
#   dmg(UDZO) 142MB / dmg(UDBZ) 119MB / tar.xz 93MB —— 同一个 .app，
#   xz 高压缩比 dmg 小 30~40%，是唯一能塞进 Gitee 100MB 附件上限的形态；
#   dmg 更适合本地分发，不适合受 100MB 限制的发布渠道。
#
# 分卷约定：包 > 100MB 时拆成 <pkg>.part1 / .part2 …（每卷 ≤95MB，留余量），
# 下载方合并：cat <pkg>.part1 <pkg>.part2 > <pkg>
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="音量剪辑器"
VERSION="${APP_VERSION:-1.0.0}"
REL="$ROOT/release"
CHUNK=95000000
DO_DMG=0
VERIFY_ONLY=0
for a in "$@"; do
  case "$a" in
    --dmg) DO_DMG=1 ;;
    --verify-only) VERIFY_ONLY=1 ;;
  esac
done

log() { printf '\033[36m[archive]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }
mkdir -p "$REL"

arch_of() {
  case "$1" in
    *darwin-x64) echo x64 ;;
    *darwin-arm64) echo arm64 ;;
    *darwin-universal) echo universal ;;
    *) echo unknown ;;
  esac
}

pack_one() {
  local app="$1"
  local arch; arch=$(arch_of "$app")
  [ "$arch" = unknown ] && { log "跳过无法识别架构的 $app"; return 0; }
  local dest="$REL/${APP_NAME}-${VERSION}-macos-${arch}.tar.xz"
  log "压缩 $(basename "$(dirname "$app")") → $(basename "$dest")"
  rm -f "$dest" "$dest".sha256 "$dest".part*
  tar -cJf "$dest" -C "$(dirname "$app")" "$(basename "$app")"
  local bytes; bytes=$(stat -f %z "$dest")
  ( cd "$REL" && shasum -a 256 "$(basename "$dest")" > "$(basename "$dest").sha256" )
  log "  $(awk -v b="$bytes" 'BEGIN{printf "%.1f MB", b/1048576}')  sha256=$(cut -c1-16 < "$dest.sha256")…"
  if [ "$bytes" -gt 104857600 ]; then
    log "  超过 100MB，分卷成 ≤95MB 的 part"
    split -b "$CHUNK" "$dest" "$dest.part"
    rm -f "$dest"
    ls -1 "$REL" | grep -F "$(basename "$dest").part" | sed 's/^/    /'
    # 合并自检：拼回来哈希必须等于原件
    cat "$REL"/"$(basename "$dest")".part* > /tmp/_join_test.tar.xz
    local h1 h2
    h1=$(shasum -a 256 /tmp/_join_test.tar.xz | cut -d' ' -f1)
    h2=$(cut -d' ' -f1 "$dest.sha256")
    rm -f /tmp/_join_test.tar.xz
    [ "$h1" = "$h2" ] && log "  分卷合并哈希一致" || die "分卷合并哈希不一致"
  fi
  if [ "$DO_DMG" = "1" ]; then
    local stage; stage=$(mktemp -d)
    cp -R "$app" "$stage/"
    ln -s /Applications "$stage/Applications"
    hdiutil create -volname "$APP_NAME" -srcfolder "$stage" -ov -format UDZO \
      "$REL/${APP_NAME}-${VERSION}-macos-${arch}.dmg" >/dev/null
    log "  dmg: $(basename "$REL/${APP_NAME}-${VERSION}-macos-${arch}.dmg")"
    rm -rf "$stage"
  fi
}

if [ "$VERIFY_ONLY" = "0" ]; then
  shopt -s nullglob
  for app in "$ROOT"/dist/"$APP_NAME"-darwin-*/"$APP_NAME".app \
             "$ROOT"/dist-arm64/"$APP_NAME"-darwin-*/"$APP_NAME".app \
             "$ROOT"/dist-universal/"$APP_NAME"-darwin-*/"$APP_NAME".app; do
    pack_one "$app"
  done
fi

log "release/ 现状："
ls -lh "$REL" | sed 's/^/  /'

# 校验：.sha256 必须与现存文件（或分卷合并结果）一致
for s in "$REL"/*.tar.xz.sha256; do
  [ -f "$s" ] || continue
  pkg="${s%.sha256}"
  want=$(cut -d' ' -f1 "$s")
  if [ -f "$pkg" ]; then
    got=$(shasum -a 256 "$pkg" | cut -d' ' -f1)
  else
    cat "$pkg".part* > /tmp/_v.tar.xz
    got=$(shasum -a 256 /tmp/_v.tar.xz | cut -d' ' -f1)
    rm -f /tmp/_v.tar.xz
  fi
  if [ "$want" = "$got" ]; then
    log "  ✓ $(basename "$pkg")"
  else
    die "  ✗ $(basename "$pkg") 哈希不符"
  fi
done
