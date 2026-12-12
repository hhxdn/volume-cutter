# 音量剪辑器 · 架构说明

按 dBFS 音量自动删除视频静音片段的 macOS 桌面工具。Electron 外壳 + Python 分析/导出核心 + 内置 ffmpeg。

## 进程与数据流

```
用户拖入视频 / ⌘O
      │
Electron 主进程 main.js
      ├─ 选空闲端口 → 起 python3 server.py（HTTP，127.0.0.1:<随机端口>）
      ├─ 轮询健康检查 → 创建 BrowserWindow 加载 http://127.0.0.1:<port>/
      └─ 退出时 kill 子进程（server.py 自身还有父 PID 看门狗，父进程消失即自杀）
      │
渲染进程 ui/app.js（剪映式三栏 + 整宽时间线）
      ├─ POST /api/analyze  → 段表（keep / delete / forced）+ 阈值 + 统计
      ├─ GET  /api/wave     → 当前视窗的毫秒级峰值包络（min/max dBFS）
      ├─ GET  /api/thumb    → 时间线胶片缩略图（按时间点抽帧，内存缓存）
      ├─ POST /api/export   → 真导出（ffmpeg filter_complex concat 重编码）
      └─ GET  /api/progress → 导出进度（pct / done / error / log）
```

`preload.js` 只暴露三类能力（选文件、拖拽取真实路径、菜单事件），渲染进程不开 Node 权限。

## 模块职责

| 文件 | 职责 | 关键点 |
| --- | --- | --- |
| `analyzer.py` | 解码、dBFS、mask、切点、段表、波形切片 | 全部纯计算，可被 CLI/GUI 共用 |
| `server.py` | HTTP 路由、导出作业（线程 + JOBS 表）、进度、取消 | 端口可被占用时自动换端口并写日志 |
| `ffmpeg_bin.py` | 定位 ffmpeg 可执行 | 按 `platform.machine()` 选 x86_64 / arm64 原生版 |
| `main.js` | 窗口、子进程生命周期、菜单、自检开关 | `SHOT` / `EVAL_JS` / `OPEN` 环境变量 |
| `ui/app.js` | 波形绘制、状态带、时间线交互、导出轮询与取消 | 唯一的界面逻辑，约 850 行 |
| `ui/style.css` | 深色剪映式三栏布局 + 时间线 | 控件一律 `min-width:0` 防溢出 |
| `scripts/*.sh` | 打包、签名、归档、发布、自检 | 见 `docs/RELEASE.md`、`docs/SKILLS.md` |

## 音频分析算法（analyzer.py）

1. **解码**：`ffmpeg -i <video> -f s16le -ac 1 -ar 16000 pipe:1` 拿单声道 PCM；无音轨时抛友好错误（界面提示并禁用导出）。
2. **20ms 帧 RMS → dBFS**：`db[i] = 20*log10(rms/32768)`，地板 -90 dB。
3. **参考响度**：取所有 > -60 dB 帧的 **95 分位**（不用平均值，避免个别爆音把基准抬高）。
4. **阈值**：
   - `relative`（默认）：`thr = ref_db - delta_db`（默认 -20 dB），自动适配录音电平；
   - `absolute`：直接给 `threshold_db`（默认 -35）。
5. **中值滤波 + mask-close**：3 点中值压毛刺；`min_silence_ms` 的一半换算成帧数做闭运算，避免一串短停顿被切碎。
6. **切点与留白**：静音区两侧各让出 `pre_keep_ms` / `post_keep_ms`（默认 200 / 250），这是"不割裂"的核心；小于 `min_cut_ms` 的删除段直接丢掉，短于 `min_keep_ms` 的保留段并入删除。
7. **强制保留**：`forced_keep` 区间从删除集合里减掉（双击救回就是这个 API）。
8. **段表**：按所有边界点切时间轴，逐段判 keep / delete / forced。

实测（`samples/speech_like.mp4`，10s）：
参考 -10.1 dBFS → 阈值 -30.1 dB → 保留 7.98s / 删除 2.02s，删除段 1.380–1.890、3.620–4.110、5.800–6.330、8.060–8.550。

## 波形为什么是"毫秒级"

- 峰值另有独立采样：`PEAK_HOP = 4`（4ms 桶，即 20ms 帧内 5 个峰），桶内取 min/max；
- 视窗宽度小到 5ms 时仍能取到 100+ 点（`scripts/smoke-test.sh` 有这条断言）；
- 定标用 95 分位而不是最大值，避免单个爆音把整条波形压扁；
- 渲染是实心蓝青镜像包络（上包络 max、下包络 min），不是细线，接近剪映观感。

## 导出

`ffmpeg -i src -filter_complex "[0:v]trim=...,setpts=PTS-STARTPTS[v0];...;[v0][v1]concat=n=k:v=1:a=0[v];[0:a]atrim/asplit..." -map "[v]" -map "[a]" -c:v libx264 -crf 20 -c:a aac`。

- 保留段来自 `/api/analyze` 的 keep 段（含 forced），服务端 `normalize_keeps` 排序去重；
- 编码器二选一：`libx264`（兼容优先）/ `videotoolbox`（硬件加速）；
- 输出路径无后缀自动补 `.mp4`；
- 进度由 ffmpeg `-progress` 的 `out_time` 解析成百分比；
- **取消语义**：先置 `job["cancelled"] = True` 再 terminate 子进程，然后删半成品，回调里不再报 success（顺序反了会留下半成品或误报完成）。

## 自检开关（main.js）

| 环境变量 | 作用 |
| --- | --- |
| `OPEN=<abs.mp4>` | 启动后直接加载该视频并分析 |
| `SHOT=/tmp/x.png` + `SHOT_DELAY=6000` | N 毫秒后截图并退出（无 GUI 也能验收界面） |
| `EVAL_JS='<js>'` + `EVAL_DELAY=2500` | 在渲染进程执行 JS 并打印 `EVAL_OK/EVAL_FAIL` |

`EVAL_JS` 超过约 20–25 秒会被 evaluate 超时静默截断——长流程请分段验证，或改用接口测试（`scripts/smoke-test.sh`）。

## 目录

```
音量剪辑器/
├── analyzer.py  server.py  ffmpeg_bin.py  main.js  preload.js  package.json
├── ui/            index.html  app.js  style.css
├── bin/           ffmpeg(x86_64)  ffmpeg-arm64(原生)
├── build/         icon.icns  icon_1024.png  logo_transparent.png
├── scripts/       打包 / 签名 / 归档 / 发布 / 自检 / CLI
├── docs/          架构（本文）/ 发布 / 排障 / 技能索引
├── samples/       10s 测试素材（gitignore）
└── dist*/         三架构打包产物（gitignore）
```
