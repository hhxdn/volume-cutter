# 技能索引（什么场景用哪个技能）

本项目的全部能力与排障经验已拆成 10 个可复用技能，同时推送在两个仓库：

- 源仓库：`https://gitee.com/hhxdn/doubao-skills.git`
- 镜像仓库：`https://gitee.com/hhxdn/deepseek-skills.git`

每个技能是一个目录，含 `SKILL.md`（frontmatter 的 `name` / `description` 决定自动触发），可选 `scripts/`、`references/`。
技能里的脚本与 `scripts/` 目录下的脚本是同一份，避免"文档一套、代码一套"。

## 场景 → 技能对照表

| 场景（你正在做什么） | 用哪个技能 | 关键产出 |
| --- | --- | --- |
| 要给视频按分贝自动删静音，先定切点参数 | `volume-cutter-audio-cut-analysis` | 20ms RMS→dBFS 全流程、95 分位参考响度、留白/最短段规则、段表算法 |
| 要做出毫秒级、像剪映那样好看的波形 | `volume-cutter-millisecond-waveform` | PEAK_HOP=4ms 峰值桶、95 分位定标、实心镜像包络、视窗切片 API |
| 时间线要分红块/绿块，能点选、双击救回、撤销 | `volume-cutter-timeline-forced-keep` | 状态带绘制、forced_keep 参与重算、撤销栈语义 |
| 要把保留段真正拼成一个视频，支持进度与取消 | `volume-cutter-export-cancel` | filter_complex concat、进度解析、取消时序、半成品清理 |
| 做 Electron 壳，里面挂 Python 分析服务 | `electron-python-sidecar` | 随机端口、健康检查、看门狗、preload 白名单、退出清理 |
| 要打 x64 / arm64 / universal 三套包并签名 | `electron-macos-universal-packaging` | universal 的 x64ArchFiles、ad-hoc 签名顺序、双架构 ffmpeg 选择 |
| 要把安装包发到 Gitee 发行版 | `gitee-release-large-asset` | 100MB 单附件限制、tar.xz 压缩、分卷与合并、API 上传 |
| 要把安装包发到 GitHub（机器连不上 github.com） | `github-ssh-release-publish` | SSH 推送、API 建仓库/发行版、附件英文名、digest 校验 |
| 想不开界面验证功能，或怀疑测试打到旧进程 | `electron-gui-selftest-harness` | SHOT / EVAL_JS / OPEN 开关、按端口杀进程、EVAL 超时 |
| 界面被嫌丑/难用，要照着剪映做深色工具界面 | `jianying-style-desktop-clip-ui` | 三栏+整宽时间线网格、控件尺寸、防溢出、状态带配色 |

## 对应本仓库的文件与脚本

| 技能 | 本仓库落点 | 可直接跑的脚本 |
| --- | --- | --- |
| 音频切点分析 | `analyzer.py`、`docs/ARCHITECTURE.md` | `scripts/analyze-cli.py` |
| 毫秒级波形 | `ui/app.js`（drawWave）、`server.py`（/api/wave） | `scripts/smoke-test.sh`（含毫秒视窗断言） |
| 时间线与救回 | `ui/app.js`（drawStatusBars / toggleForced / undo） | — |
| 导出与取消 | `server.py`（run_export）、`ui/app.js`（轮询/取消） | `scripts/smoke-test.sh` |
| Electron + Python | `main.js`、`preload.js` | `scripts/smoke-test.sh --gui` |
| 三架构打包 | `scripts/build-macos.sh`、`ffmpeg_bin.py` | `./scripts/build-macos.sh all` |
| Gitee 发布 | `scripts/publish-gitee.sh` | `TAG=v1.0.0 ./scripts/publish-gitee.sh` |
| GitHub 发布 | `scripts/publish-github.sh` | `./scripts/publish-github.sh` |
| 自检 | `main.js` 自检开关 | `./scripts/smoke-test.sh` |
| 界面规范 | `ui/style.css`、`docs/ARCHITECTURE.md` | — |

## 怎么安装这些技能

```bash
git clone https://gitee.com/hhxdn/doubao-skills.git
cd doubao-skills
./install.sh                 # 装到 ~/.claude/skills（已存在则跳过）
./install.sh --force         # 覆盖

# 或只装本项目相关的 10 个
for s in volume-cutter-* electron-python-sidecar electron-macos-universal-packaging \
         gitee-release-large-asset github-ssh-release-publish electron-gui-selftest-harness \
         jianying-style-desktop-clip-ui; do
  cp -R "$s" ~/.claude/skills/
done
```

镜像仓库同步不要手改两份：在 `doubao-skills` 根目录

```bash
node sync-skills.js --check              # 校验清单
node sync-skills.js --to deepseek --all --apply
```

## 使用技能时的最短路径

```bash
# 纯算法回归（秒级）
./scripts/analyze-cli.py samples/speech_like.mp4 --delta-db 20

# 接口全链路（分析→波形→缩略图→导出→成片校验）
./scripts/smoke-test.sh

# 打包+签名+归档
./scripts/build-macos.sh arm64

# 发布
TAG=v1.0.1 ./scripts/publish-gitee.sh
TAG=v1.0.1 ./scripts/publish-github.sh
```
