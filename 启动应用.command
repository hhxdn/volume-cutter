#!/bin/bash
# 双击启动桌面版（Electron 外壳）。若未安装依赖则自动安装一次。
cd "$(dirname "$0")" || exit 1
if [ ! -x "./node_modules/.bin/electron" ]; then
  echo "首次启动，正在安装依赖（约 1 分钟）…"
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install --no-audit --no-fund || exit 1
fi
exec ./node_modules/.bin/electron .
