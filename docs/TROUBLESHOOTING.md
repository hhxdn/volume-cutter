# 排障手册（现象 → 根因 → 处置）

按"你在界面/终端看到什么"查起。每条都在这台 Intel 机器（macOS 11+、Electron 33、ffmpeg 9.0.2）上真实发生过。

## A. 波形与时线

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| 波形"太粗糙"，缩放后是一根根柱子 | 波形采样沿用了 20ms 的判定帧，缩放到毫秒级就没有细节 | 峰值走独立桶：`PEAK_HOP = 4`（4ms），桶内取 min/max；`/api/wave` 按视窗实时切片 |
| 5ms 小窗波形塌成一条直线 | 视窗内桶数不足，或没有按视窗重新采样 | 测：`/api/wave?start=1.0&end=1.05&points=800` 应返回 100+ 点（smoke-test 已断言） |
| 整条波形被一个爆音压扁 | 定标用了全段最大值 | 改用"有声帧 95 分位"定标；过高的峰值裁到 100% 高度 |
| 波形像一根细线、不像剪映 | 只画了中点/单线 | 画实心镜像包络：上边 max、下边 min，中间填充渐变；再叠 3 点平滑 |
| 缩放到极限后红块和波形对不上 | 红块用时间轴坐标重算，没跟随视窗变换 | `drawSegments` / `drawStatusBars` 都从 `t0..t1` 视窗换算像素，缩放后重绘 |
| 右侧属性栏控件超出面板、被裁掉 | 原生 `select` 有 `min-width:104px`，窄栏里把两列 grid 撑破 | 全局 `select{min-width:0}`、`.row2 input/select{min-width:0}`、`.txt{min-width:0}`，`.rs{overflow:hidden}` |
| 页面比窗口宽、横向滚动条 | `[hidden]` 被自定义样式覆盖，或控件 `width:100%` 没进 `border-box` | 保留 `*{box-sizing:border-box}` 与 `[hidden]{display:none!important}` |

## B. 剪辑质量

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| 切完听起来"断"、"跳" | 直接在静音边界切，没留缓冲 | `pre_keep_ms` / `post_keep_ms` 默认 200/250，两侧各让出后仍保留自然气息；用户可调 |
| 删除段太碎，几十段 | 一串短停顿被各自判定为独立静音 | `mask-close`：`min_silence_ms/2` 帧的闭运算先合并；`min_cut_ms` 再丢掉过短删除段 |
| 保留段碎成 0.1s 小片 | 相邻删除段之间只剩极短保留 | `merge_ranges(min_keep_ms)` 合并，短于 `min_keep_ms` 的保留段并入删除 |
| 首段/末段只剩 0.0x 秒 | 开头/结尾本身是静音，让白后剩不多 | 若 `delete[0].start < min_keep` 就把首段扩到 0，末段同理贴到总时长 |
| 不同素材切法差很多 | 用了绝对阈值（-35dB），而各素材录音电平不同 | 默认 `mode=relative`：阈值 = 有声帧 95 分位 − `delta_db`，自动适配电平 |
| 双击救回没反应 / 救回后又删了 | 只改了前端状态，没参与段表重算 | `forced_keep` 区间进入 `analyze(params)`，服务端从 delete 里 `subtract`，再 `build_segments` 重算；同时把旧段表压进撤销栈 |
| 撤销一次退两步 | 救回和撤销都各自 push 了一份状态 | 只在"段表实际变化"时 push；⌘Z 与时间线按钮共用同一栈 |
| 导出时长和预估差很多 | 段表未按帧对齐，ffmpeg 又按关键帧/时间戳重排 | 当前按秒级 trim（`setpts=PTS-STARTPTS`），误差在几十毫秒内；追求帧精确需先转 CFR 再 trim |

## C. 播放与预览

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| 预览没声音 | `<video muted>` 被设成 true，或没设 volume | 断言 `muted:false volume:1 readyState:4`；`playWithHint` 里统一处理 |
| **竖屏视频预览只露出上半截、下半截被切掉**（横屏视频却正常） | `#video` 用 `height:100%` 撑在 grid 容器里，百分比高度对着"行高未定"的网格区域解析不成立，退回按自身宽高比撑开：720×1280 的视频元素被撑成 888×1578（应为 888×449），超出 `.viewer` 的部分被 `overflow:hidden` 裁掉，画面上只剩顶部约 1/3。横屏 16:9 恰好算出来的高度≈容器高度，所以"看起来没问题"，导致这个 bug 只在竖屏/方形素材上暴露 | 预览视频改绝对定位框死：`.viewer{position:relative;overflow:hidden;padding:0}` + `#video{position:absolute;inset:14px 20px;width:calc(100% - 40px);height:calc(100% - 28px);object-fit:contain}`。验收：竖屏 720×1280 截图应为 253×449 居中窄条 + 左右黑边，`getBoundingClientRect()` 高度必须等于 `.viewer` 内容高度而不是视频自身比例算出的值 |
| 点片段不跳转 | 只改了 playhead 没 seek | `video.currentTime = seg.start`，再重绘 playhead 与状态带 |
| 空格播放/暂停失效 | 焦点在输入框里 | keydown 里判断 `e.target.tagName`，输入框内不劫持空格 |
| 没有音轨的视频卡在"分析中" | ffmpeg 抽音频失败但异常被吞 | analyzer 抛 `RuntimeError("没有音轨")`，界面显示提示并禁用导出 |

## D. 导出与文件

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| 取消导出后留下半个 mp4 | 先 terminate 再置标记，回调仍继续写文件/报完成 | **先** `job["cancelled"]=True`，**再** terminate，然后删半成品，回调里检查标记不报 success |
| 取消后按钮不收起、进度条停着 | 完成/失败/取消三态没收口 | 统一 `finishExport(state)` 收口按钮与进度文案（"已取消导出，没有留下半成品文件"） |
| 用户填路径不带后缀，找不到文件 | 直接用了用户输入 | 无扩展名时自动补 `.mp4` |
| 导出报 `-filter_complex_script` 不支持 | 内置 ffmpeg 9.x 移除了 `-filter_complex_script` | 改用 `-filter_complex`（大表达式可直接内联）或新版 `-/filter_complex=@file` |
| 导出无声 | concat 后没 map 音频，或保留段没对应 atrim | 视频、音频分别 trim 后 `concat`，`-map [v] -map [a]`，编码 `-c:a aac` |
| 硬件加速导出反而更慢/花屏 | VideoToolbox 对某些分辨率与 profile 不友好 | 默认 `libx264`（兼容优先），VideoToolbox 只作为可选项 |

## E. 进程与自测（最容易把结论测错的地方）

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| `pgrep -f "python3 server.py"` 杀不掉服务 | 进程命令行实际是 `.../Python server.py`（macOS 自带 python 的进程名是大写 Python） | 用端口杀：`lsof -ti tcp:8765 \| xargs kill -9`；脚本里统一这么做 |
| 测试改了代码但结果没变 | 端口被占，server 自动换到 8769，测试打到旧进程 | 随机端口起服务 + 读日志确认实际端口；每次测试前按端口杀干净 |
| `EVAL_JS` 没输出 | evaluate 20–25s 超时被静默截断 | 长流程分段；或直接走 HTTP 接口（`scripts/smoke-test.sh`） |
| `SHOT` 截图偶发不存在 | 截图与 `app.quit()` 竞态 | `SHOT_DELAY` 给足（≥6000ms）；截图后读文件再判断，不要立即 sleep 退出 |
| 新起的实例秒退 | Electron `requestSingleInstanceLock()`，已有实例在跑 | 测试前 `pkill -f "音量剪辑器.app/Contents/MacOS"` |
| 安装版启动但界面空白 | Python 子进程没起来（缺 numpy 或路径带空格） | 看主进程日志；`ffmpeg_bin.py` 与 `server.py` 都用绝对路径 |

## F. 打包与发布

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| universal 拼接中断：`not covered by the x64ArchFiles rule` | 两 slice 里 `bin/ffmpeg` 是字节相同的非 fat 二进制 | `--osx-universal.x64ArchFiles="Contents/Resources/app/bin/**"` |
| Apple Silicon 上分析卡死/闪退 | 内置 arm64 子进程未签名，被系统 SIGKILL | 先签 `bin/ffmpeg-arm64`，再 `codesign --force --deep --sign -`；签名前 `xattr -c` |
| Gitee 上传 400：`文件大小已超出限制：100 MB` | 单附件硬限 100MB（dmg 142MB 必然超） | 改 `tar -cJf`（xz 小 30–40%）；仍超则 `split` 分卷 + `cat` 合并 |
| Gitee 推送 `send-pack: unexpected disconnect` | 单次 pack 太大 / 网络抖动 | `git config http.postBuffer 524288000`、`http.lowSpeedLimit=0`、`http.lowSpeedTime=999999` |
| GitHub 附件名变成 `-1.0.0-macos-x64.tar.xz` | GitHub 清洗非 ASCII 文件名 | 附件统一英文名 `volume-cutter-<ver>-macos-<arch>.tar.xz` |
| `github.com:443` 连不通（75s 超时） | 本机到 github.com 的 HTTPS 被墙 | git 走 SSH（22 通）；HTTP 走 `api.github.com` / `uploads.github.com`（这两条通） |
| 打包后 Dock 图标还是 Electron 默认 | `--icon` 没生效或 icns 不合规 | `iconutil -c icns build/icon.iconset`，必须含 16~1024 全尺寸；`--icon=build/icon.icns` |
| 图标白底难看 | 原始 PNG 是白底 | 四边灌水去白（徽章内部白色保留），边缘 2px 反解出半透明，生成透明底 icns |
| 安装后首次打开报"已损坏" | 未签名/未公证 + quarantine | 右键「打开」或 `xattr -dr com.apple.quarantine`；包内已做 ad-hoc 签名 |
| 资源定位失败（`bin/ffmpeg` 找不到） | 相对路径基于 `__file__` 但在打包环境里路径不同 | 统一用 `os.path.dirname(os.path.abspath(__file__))`；`ffmpeg_bin.py` 已经这样做 |

## 快速定位顺序

1. 先看**谁在跑**：`ps aux | grep -E "音量剪辑器|server.py|ffmpeg"`、`lsof -ti tcp:<port>`。
2. 再看**日志**：Electron 主进程 stdout、`server.py` 的 `/tmp/*.log`、ffmpeg stderr（导出失败时打印末尾 10 行）。
3. 再做**最小复现**：`./scripts/analyze-cli.py <video>`（纯算法）→ `./scripts/smoke-test.sh`（接口全链路）→ GUI 截图。
4. 最后才怀疑 UI 层。绝大多数"界面不对劲"其实是端口/进程/编码器层面的老进程。
