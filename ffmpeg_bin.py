#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""定位 ffmpeg 可执行文件。

优先级：环境变量 FFMPEG_BIN > 项目自带按架构匹配的 bin/ffmpeg > 系统常见路径 > PATH 中的 ffmpeg > imageio-ffmpeg 内置。
这样双击启动时不依赖用户机器是否装过 ffmpeg，并让 Apple Silicon 走原生 arm64 版而不是 Rosetta 转译。
"""
import os
import platform
import shutil
import sys

# 项目根目录（本文件所在目录）
BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _bundled_candidates() -> list:
    """按 CPU 架构给出随包 ffmpeg 的候选路径，arm64 机器优先用原生版。

    bin/ffmpeg-arm64 只放原生 arm64 二进制，bin/ffmpeg 保留 x86_64（Intel 原生或 Rosetta 下都可用）。
    这样 arm64 包、universal 包、x64 包共用一个 app 目录也能各自选对二进制，避免编码被 Rosetta 拖慢。
    """
    arch = (platform.machine() or "").lower()
    names = []
    if arch == "arm64":
        names.append("ffmpeg-arm64")
    names.append("ffmpeg")           # Intel 机器、以及 arm64 机器上原生版缺失时的回退
    return [os.path.join(BASE_DIR, "bin", n) for n in names]


def ffmpeg_exe() -> str:
    # 1) 环境变量显式指定
    env = os.environ.get("FFMPEG_BIN")
    if env and os.path.isfile(env):
        return env

    # 2) 项目自带的可执行文件（按架构优先，最稳）
    for local in _bundled_candidates():
        if os.path.isfile(local) and os.access(local, os.X_OK):
            return local

    # 3) 系统常见安装路径
    for cand in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"):
        if os.path.isfile(cand):
            return cand

    # 4) PATH 查找
    found = shutil.which("ffmpeg")
    if found:
        return found

    # 5) pip 包 imageio-ffmpeg 自带的二进制
    try:
        import imageio_ffmpeg  # type: ignore

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        pass

    raise RuntimeError("未找到 ffmpeg：请把 ffmpeg 放进 bin/ 目录，或执行 brew install ffmpeg")


def has_filter(name: str) -> bool:
    """简单检查某个 ffmpeg 滤镜是否存在（本项目用不到，保留给后续扩展）。"""
    import subprocess

    try:
        out = subprocess.run(
            [ffmpeg_exe(), "-hide_banner", "-filters"],
            capture_output=True, text=True, timeout=20,
        ).stdout
        return name in out
    except Exception:
        return False


if __name__ == "__main__":
    print(ffmpeg_exe())