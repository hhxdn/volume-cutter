# 音量剪辑器（按分贝自动删除静音片段）

一个本地运行的小工具：分析视频音轨，把**低于设定分贝、且持续够久**的片段自动标记为删除，并在删除点两侧各保留可配置的毫秒数，避免切完听起来断裂。导出时用 ffmpeg 精确重编码拼接。

## 启动

三种方式，任选一种：

1. **桌面版（推荐）**：双击 `音量剪辑器.app`（在 `dist/音量剪辑器-darwin-x64/` 下）。里面有 Electron 外壳，自带 ffmpeg，不用开终端、不用浏览器。
2. **从源码起桌面版**：双击 `启动应用.command`（首次会自动 `npm install`，约 1 分钟）。
3. **浏览器版**：双击 `启动.command`，自动打开 `http://127.0.0.1:8765`。改前端代码时用这个最方便，刷新即可。

不需要额外装 ffmpeg：已内置在 `bin/`。分析核心装了 numpy 就走向量化，没装自动走纯 Python 路径（10 分钟视频约 1 秒）。

## 桌面版（Electron）

- 架构：主进程 `main.js` 起一个 Python 子进程跑 `server.py`（随机空闲端口，避开 8765 冲突），窗口加载同一个页面；`preload.js` 只暴露文件选择、拖拽取路径、菜单事件三类能力，渲染进程不开 node 权限。
- 桌面端专属：**把视频拖进窗口**即可导入、原生打开对话框（⌘O）、⌘E 导出、⌘Z 撤销手动修改、无地址栏、红绿灯按钮留白与标题栏拖动区。
- 进程管理：主进程退出会杀掉 Python 子进程，`server.py` 里还有父进程 PID 看门狗，父进程异常消失时自己退出——不会留孤儿进程。
- 重新打包：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npx electron-packager@17 . 音量剪辑器 --platform=darwin --overwrite --out=dist --ignore="/node_modules" --icon=build/icon.icns --ignore="/samples" --ignore="/screenshots" --ignore="/dist"`。产物约 330MB（Electron 框架 250MB + 内置 ffmpeg 80MB）。

## 发行包（三个架构版本）

| 包 | 架构 | 大小(tar.xz) | 谁该下 |
| --- | --- | --- | --- |
| `音量剪辑器-1.0.0-macos-x64.tar.xz` | 仅 Intel x86_64 | 93 MB | Intel Mac；Apple Silicon 靠 Rosetta 2 也能跑 |
| `音量剪辑器-1.0.0-macos-arm64.tar.xz` | 仅 Apple Silicon arm64 | 79 MB | M 系列 Mac，原生速度、不装 Rosetta |
| `音量剪辑器-1.0.0-macos-universal.tar.xz` | x86_64 + arm64 二合一 | 154 MB | 一支包分发两种机器（超 Gitee 100MB 附件上限，拆成 `.part1`/`.part2`） |

- universal 包下载后需先合并：`cat 音量剪辑器-1.0.0-macos-universal.tar.xz.part1 音量剪辑器-1.0.0-macos-universal.tar.xz.part2 > 音量剪辑器-1.0.0-macos-universal.tar.xz`，再解压。
- 内置 ffmpeg 按架构分发：`bin/ffmpeg` 是 x86_64（87MB 解压前），`bin/ffmpeg-arm64` 是原生 arm64；`ffmpeg_bin.py` 读 `platform.machine()` 决定用哪个，arm64 包只带原生那只，universal 包两只都带。这样 Apple Silicon 上编码不会被 Rosetta 拖慢。
- 打包命令（`--arch` 换 `x64` / `arm64` / `universal`；universal 必须声明哪些文件是 x64-only，否则拼接会因非 fat 二进制报错）：
  ```
  npx electron-packager@17 . 音量剪辑器 --platform=darwin --arch=universal --out=dist-universal \
    --icon=build/icon.icns --app-bundle-id=com.hhxdn.volumecutter --app-version=1.0.0 \
    --osx-universal.x64ArchFiles="Contents/Resources/app/bin/**" \
    --ignore="/node_modules" --ignore="/samples" --ignore="/screenshots" --ignore="/dist" --ignore="/dist-arm64" --ignore="/dist-universal"
  ```
- 打完必须 ad-hoc 签名，否则 Apple Silicon 上未签名的 arm64 子进程会被系统直接杀掉：先 `codesign --force --sign - <app>/Contents/Resources/app/bin/ffmpeg-arm64`，再 `codesign --force --deep --sign - <app>`。
- 压缩用 `tar -cJf`（xz 比 dmg 小 40%，是唯一能塞进 Gitee 100MB 单附件上限的形态）。

## 图标

- 原始素材：`/Users/mac/Desktop/hhxdn.png`；去白底后的透明版：`build/logo_transparent.png`。
- 做法：从画布四边向内灌水，只吃与边缘连通的白色（徽章内部的白色圆环保留），边缘 2px 用"对白底反解"算半透明，所以没有白边锯齿。
- `build/icon_1024.png` 是 1024 画布、主体 824px 的 macOS 图标版；`build/icon.icns` 由 `iconutil` 合成。
- 开发模式（`npm start`）在 `main.js` 里用 `app.dock.setIcon()` 设 Dock 图标；打包版由 `--icon=build/icon.icns` 生效。

## 界面怎么用

界面照剪映专业版的骨架做：顶栏 + 左侧素材栏 + 中间预览 + 右侧属性栏，时间线整宽铺在底部。

1. **导入**：拖视频进窗口、点左下「导入视频」，或 `⌘O`。导入后自动分析，左栏出现素材卡和封面。
2. **看结果**：时间线视频轨是胶片缩略条——正常显示=保留，压红加斜纹=将删除（左上角标着时长），橙=已救回；两条轨道底部各压一条状态带（绿=保留、红=会删、橙=已救回），扫一眼就知道整片节奏。下面是毫秒级音频波形（剪映那种实心镜像包络）。左栏「待删除片段」列着每一段，点一条就跳过去。
3. **改结果**：双击红块救回（再双击取消）；单击选中，右侧「当前片段」卡可一键保留或循环试听；右侧调 dB / 最短静音 / 切点留白，改完自动重算；滚轮缩放（0.25ms/点）、拖动平移、`0` 回全览、`⌘Z` 撤销。
4. **导出**：右上「导出」，默认存原目录、文件名加 `_已剪辑`；手填路径不带后缀会自动补 `.mp4`。导出中显示真实进度（编码百分比 + 已处理/总时长），可随时点「取消导出」，取消会清掉半成品文件；完成后「在访达中显示」。

## 参数含义

| 参数 | 作用 |
| --- | --- |
| 判定方式 | 相对人声响度：先算出人声的平均响度，删除"比它低 N dB"的部分；绝对分贝：直接卡一条 dBFS 阈值 |
| 低于人声 20 dB | 相对模式下的落差。20 dB 是较激进的默认值，说话间隙能切干净；人声小的素材可降到 15 dB |
| 阈值 -35 dBFS | 绝对模式下的固定阈值。数字音频没有真实声压，只有相对满刻度的 dBFS |
| 最短静音 300 ms | 短于这个长度的停顿不处理，避免把词间换气切碎 |
| 删除点前保留 200 ms | 每段删除的起点往右让出的时间，保住说话前的吸气声 |
| 删除点后保留 250 ms | 每段删除的终点往左让出的时间，保住尾音和混响余音 |
| 最短切割 150 ms | 算出来不足这个长度的删除区间直接放弃 |
| 最短保留 200 ms | 删除区间之间短于这个长度的"保留孤岛"会被并进删除，避免一抖一抖 |

## 技术实现

- **解析**：`ffmpeg -vn -ac 1 -ar 16000 -f s16le` 只解音频流，1 小时视频约几秒。解码结果按文件缓存，调参时不会重新解码。
- **两套分辨率**：
  - 判定用 20ms 窗 RMS → dBFS → 3 点中值滤波（够准也够快）；
  - 显示用 **0.25ms（4 个采样点）峰值包络**，`/api/wave?start=&end=&points=` 按当前视窗取切片并聚合成像素列，缩放平移时反复拉取，前端有缓存。
- **判定**：阈值分割 + 闭运算（填掉短促掉电平）+ 静音段两侧内缩 pre/post 毫秒 + 区间合并 + 短保留段并入删除。
- **手动保留**：前端把时间区间回传，后端从删除区间做集合减法，并把该区间边缘作为独立分段返回，所以能显示橙色并反复取消。
- **导出**：`trim/atrim` 逐段截取 → `concat` 拼接，音视频同一区间、时间戳归零，切点按帧对齐，不会花屏或音画不同步。可选硬件编码（VideoToolbox）或 libx264。

## 已实现能力清单

- 导入：拖拽 / 导入按钮 / ⌘O / 深链 `?path=`；素材卡显示封面与时长。
- 分析：相对人声落差与绝对 dBFS 两套判定；最短静音、切点前后留白、最短切割、最短保留四项毫秒参数；轻/中/重三档预设；改任一参数自动重算（防抖）。
- 展示：毫秒级（0.25ms）波形、填充包络、按视窗定标满幅；红/绿/橙三分区 + 轨道底部状态带；胶片缩略条；秒级刻度尺；单击选中并跳转、滚轮缩放、拖拽平移、±按钮、全览（`0`）。
- 人工干预：双击红块或「保留这一段」救回，再操作可取消；40 步撤销（`⌘Z` 或时间线 ↶）；循环试听单段。
- 导出：keep 区间逐段 trim+atrim→concat，音视频同区间；libx264 与 VideoToolbox 两条编码路径；实时进度、取消、在访达显示；整片保留时直接复制原文件不重编码。
- 异常：无音轨 / 解码失败给一句人话，分析失败时禁用导出。
- 播放：预览带声音，空格键播放/暂停，缓冲时提示。

## 已知没做的

- 一次只处理一个文件（没有批量队列）。
- 时间轴以帧为粒度对齐，每段端点最多偏 1 帧（25fps ≈ 40ms），多段累积后成片可能比统计值长几十毫秒。
- 没有波形上直接拖动切割点的交互（只能在参数里调留白），也没有音量增益、淡入淡出。

## 限制

- 数字音频无法测量真实声压（dB SPL），"20 分贝"只能理解成 dBFS 或相对人声的落差。
- 剪辑是重编码，不是无损切割；要无损只能切关键帧，精度会落到 1–2 秒。
- 目前一次处理一个文件；批量处理可以在此基础上加目录遍历。