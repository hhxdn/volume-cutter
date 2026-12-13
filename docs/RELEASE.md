# 发布流程（macOS 三架构 · Gitee + GitHub）

一条流水线：打包 → 修剪跨架构二进制 → ad-hoc 签名 → tar.xz 归档 → 发布。所有步骤都已脚本化，命令见文末。

## 0. 为什么是三个包

| 包 | 架构 | 用途 |
| --- | --- | --- |
| x64 | 仅 Intel | Intel Mac；Apple Silicon 走 Rosetta 2 |
| arm64 | 仅 Apple Silicon | M 系列原生，不装 Rosetta，编码不走转译 |
| universal | x86_64 + arm64 | 一支包分发两种芯片，体积翻倍 |

Electron 33 起最低要求 macOS 11 (Big Sur)。ffmpeg 内置两份，`ffmpeg_bin.py` 按 `platform.machine()` 选择：
arm64 机器用 `bin/ffmpeg-arm64`，其他用 `bin/ffmpeg`。

## 1. 打包

```bash
./scripts/build-macos.sh all        # x64 + arm64 + universal
./scripts/build-macos.sh arm64      # 只打 arm64（约 3 分钟）
SKIP_UNIVERSAL=1 ./scripts/build-macos.sh all
```

脚本内部就是 `npx electron-packager@17`，关键参数：

```
--platform=darwin --arch=<x64|arm64|universal> --out=dist[-arm64|-universal]
--icon=build/icon.icns --app-bundle-id=com.hhxdn.volumecutter --app-version=1.0.0
--ignore=/node_modules --ignore=/samples --ignore=/screenshots --ignore=/dist*
```

**universal 的坑（必记）**：默认拼接会失败：

```
Detected file "Contents/Resources/app/bin/ffmpeg" that's the same in both x64 and arm64
builds and not covered by the x64ArchFiles rule: "undefined"
```

因为两个 slice 里 `bin/ffmpeg` 是字节相同的**非 fat 二进制**。必须显式声明：

```
--osx-universal.x64ArchFiles="Contents/Resources/app/bin/**"
```

## 2. 修剪与签名

- **修剪**：arm64 包删掉 `bin/ffmpeg`（x86_64，43–77MB 白占体积）；x64 包删掉 `bin/ffmpeg-arm64`；universal 两只都留。
  体积效果：arm64 包从 363MB → 281MB，tar.xz 从 97MB → 79MB（正好能进 Gitee 100MB 限制）。
- **签名**：`codesign --force --sign -`（ad-hoc，不需要开发者证书）。顺序很重要：
  1. 先给 `Contents/Resources/app/bin/*` 里的每个 ffmpeg 单独签；
  2. 再 `codesign --force --deep --sign - <app>`；
  3. 最后 `codesign --verify --deep --strict <app>` 必须通过。

  **Apple Silicon 上未签名的 arm64 子进程会被系统 SIGKILL**（表现为托盘无反应、分析卡死）。另外签名前 `xattr -c` 清掉扩展属性，避免带 quarantine 的二进制签不上。

- **首次打开**：未公证的包 Gatekeeper 会拦。右键「打开」，或
  `xattr -dr com.apple.quarantine /Applications/音量剪辑器.app`。这一步写进发行版说明。

## 3. 归档（tar.xz，不是 dmg）

同一份 `.app` 的三种产物实测：

| 形态 | 体积 | 能否传 Gitee（单附件 100MB） |
| --- | --- | --- |
| dmg（UDZO，默认） | 142 MB | ❌ |
| dmg（UDBZ，bzip2） | 119 MB | ❌ |
| **tar.xz** | **93 MB（x64）/ 79 MB（arm64）** | ✅ |

结论：发行渠道一律 `tar.xz`（`tar -cJf`，bsdtar 自带 xz 支持）；dmg 只用于本地分发。
universal 154MB 仍超限 → 用 `split -b 95000000` 拆 `part1/part2`，下载方 `cat` 合并。

```bash
./scripts/make-release-archives.sh            # 压缩 + sha256 + 超限自动分卷 + 合并自检
./scripts/make-release-archives.sh --dmg      # 额外产 dmg（本机安装用）
./scripts/make-release-archives.sh --verify-only
```

## 4. 发布到 Gitee

```bash
TAG=v1.0.0 ./scripts/publish-gitee.sh
DRY_RUN=1 TAG=v1.0.0 ./scripts/publish-gitee.sh   # 只打印计划
```

- 凭据：`printf 'protocol=https\nhost=gitee.com\n\n' | git credential fill` 取 password（即 access_token），脚本不硬编码。
- 接口：`POST /repos/{owner}/{repo}/releases` 建发行版；`POST .../releases/{id}/attach_files` 传附件（multipart 字段名 `file`）。
- **硬限制**：单附件 100MB，超了返回 `400 {"message":"验证失败：文件大小已超出限制：100 MB"}`。
  **实测口径**：这个 100MB 指 100,000,000 字节——97,569,084 和 98,223,736 都能上传成功；161MB 的 universal 必须分卷。
  脚本 `ATTACH_LIMIT=99500000`：单文件能过就不分卷（x64 98.2MB 走单文件），超过才 `split` 成 `.part1/.part2`；万一被 400 拒绝会自动回落分卷重传。
- 重复跑幂等：同 tag 会复用已有 release，已存在的附件跳过。
- **同版本重发**：`REPLACE=1` 先删同名旧附件再上传（否则会被"跳过已存在"挡掉）。分卷包的卷数与卷名变化时要一起处理旧卷。
- 发布后核对：`GET .../attach_files` 列表大小与本地一致；下载直链实测 HTTP 200。

## 5. 发布到 GitHub

```bash
./scripts/publish-github.sh
```

- **网络**：这类机器上 `github.com:443` 常连不通（`Failed to connect after 75s`），但 **SSH 22 通**。
  所以 git 推拉走 `git@github.com:hhxdn/<repo>.git`，HTTP API 走 `api.github.com` / `uploads.github.com`。
  自检：`ssh -T git@github.com` 应打印 `Hi <user>! You've successfully authenticated`。
  **坑**：`ssh -T` 认证成功也返回**退出码 1**（GitHub 不给 shell），在 `set -o pipefail` 下
  `ssh ... | grep -q ...` 会被判失败、误报"ssh 不通"。正确写法：`{ ssh ... || true; } | grep -q ...`。
- 建仓库：`POST /orgs/hhxdn/repos`（body: name/description/private），别建到个人空间。
- 发布：`POST /repos/{repo}/releases` → `POST uploads.github.com/repos/{repo}/releases/{id}/assets?name=<file>`。
- **坑**：GitHub 会清洗附件名里的非 ASCII 字符，中文名上传后变成 `-1.0.0-macos-x64.tar.xz`。
  所以统一用英文名 `volume-cutter-<ver>-macos-<arch>.tar.xz`。
- 校验：上传返回体里的 `digest`（`sha256:...`）与本地哈希直接比对，不用下载整包。
- **同版本重发**：`REPLACE=1` 先 `DELETE /repos/{repo}/releases/assets/{asset_id}` 删旧资产再上传（注意是 `/releases/assets/` 而不是 `/releases/{id}/assets/`）。
- GitHub 单附件上限 2GB，universal 154MB 直接传，不需要分卷。

## 6. 发布前自检清单

```bash
./scripts/smoke-test.sh                       # 11 项断言（分析/波形/缩略图/导出/成片）
./scripts/smoke-test.sh ~/Desktop/xxx.mp4     # 真实长视频
./scripts/make-release-archives.sh --verify-only
file <app>/Contents/MacOS/音量剪辑器          # x64 / arm64 / universal 三选一必须符合预期
codesign --verify --deep --strict <app>
ls -lh release/                               # 单包 >100MB 时必须已分卷
```

## 7. 版本号

`APP_VERSION` 环境变量贯穿：打包 `--app-version`、归档文件名、发布附件名。
`package.json` 的 version 与 release tag 保持一致（`v<version>`）。

## 8. 一页命令速查

```bash
# 全新机器
./scripts/fetch-ffmpeg.sh                     # 拉双架构 ffmpeg（含 arm64 镜像源）
./scripts/build-macos.sh all                  # 打包+签名+归档
./scripts/smoke-test.sh --gui                 # 端到端 + 截图
./scripts/publish-gitee.sh TAG=v1.0.0
./scripts/publish-github.sh TAG=v1.0.0
```
