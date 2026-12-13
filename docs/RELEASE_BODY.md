# 音量剪辑器 v1.0.0（macOS）

按音量自动删掉安静片段，切点两侧留白，剪映式红绿预览与毫秒级波形，双击可救回片段。

## 本次重发修复

- **竖屏 / 方形素材预览只显示上半截**：预览区原用 `height:100%` 挂在 grid 行里，竖屏 720×1280 会把视频元素按自身比例撑到 1578px 高，超出部分被裁掉，只剩顶部约 1/3；横屏 16:9 恰好算得下所以看不出来。现改为绝对定位把盒子框死 + `object-fit:contain`，任意比例素材都能完整显示，两侧留黑边不变形。

## 三个包怎么选

| 包 | 适用机型 | 体积 |
| --- | --- | --- |
| `macos-x64` | Intel Mac | 93.7 MiB |
| `macos-arm64` | Apple Silicon（M1/M2/M3/M4）原生 | 78.7 MiB |
| `macos-universal` | 两种都能跑（体积大） | 154 MiB |

## 安装

```bash
tar -xJf 音量剪辑器-1.0.0-macos-arm64.tar.xz
mv 音量剪辑器.app /Applications/
xattr -dr com.apple.quarantine /Applications/音量剪辑器.app   # 首次打开若提示"已损坏"
open /Applications/音量剪辑器.app
```

Gitee 单附件上限 100MB，超限的包已按 95MB 分卷，下载后先合并再解压：

```bash
cat 音量剪辑器-1.0.0-macos-universal.tar.xz.part1 音量剪辑器-1.0.0-macos-universal.tar.xz.part2 > 全量.tar.xz
shasum -a 256 全量.tar.xz    # 与 .sha256 比对
```

## 校验

每个包旁的 `.sha256` 是发布时的哈希；解压后先比对再安装。

## 系统要求

macOS 11（Big Sur）及以上；无需安装 ffmpeg（已内置）。
