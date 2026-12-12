#!/bin/bash
# 双击启动：用 macOS 自带 python3 跑本地服务，并自动打开浏览器
# 依赖只有 ffmpeg（已内置在 bin/ 目录），不需要 pip 安装任何东西
cd "$(dirname "$0")" || exit 1

PY=/usr/bin/python3
if [ ! -x "$PY" ]; then
  PY=$(command -v python3)
fi
if [ -z "$PY" ]; then
  echo "未找到 python3，请先安装 Xcode 命令行工具：xcode-select --install"
  read -r -p "按回车退出..."
  exit 1
fi

echo "启动音量剪辑器…（关闭此窗口即停止服务）"
"$PY" server.py