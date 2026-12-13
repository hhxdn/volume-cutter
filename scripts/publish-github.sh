#!/usr/bin/env bash
# 把 volume-cutter 发布到 GitHub（组织 hhxdn）：SSH 推送 + Release + 附件上传。
#
# 用法：
#   ./scripts/publish-github.sh              # 推送 main + 建/复用 v1.0.0 release 并上传
#   TAG=v1.0.1 ./scripts/publish-github.sh
#   DRY_RUN=1 ./scripts/publish-github.sh
#   REPLACE=1 ./scripts/publish-github.sh     # 同名资产先删旧再传（同版本重发包用）
#
# 为什么走 SSH 而不是 HTTPS：
#   这类机器上 github.com 的 443 经常连不通（curl 75s 超时），但 ssh 22 通常可用，
#   `ssh -T git@github.com` 能打印 “Hi <user>! You've successfully authenticated”。
#   api.github.com / uploads.github.com 是通的，所以 HTTP API 照用，只有 git 推拉改走 SSH。
#
# 已知坑：
#   1. GitHub 会把发行版附件名里的非 ASCII 字符清洗掉（中文名会变成 "-1.0.0-macos-x64.tar.xz"），
#      所以这里统一用英文文件名 volume-cutter-<ver>-macos-<arch>.tar.xz；
#   2. 上传后 GitHub 会计算 digest(sha256)，脚本会拿它和本地哈希比对，比下载整包校验快得多；
#   3. GitHub 单附件上限 2GB，universal 154MB 可直接传，不需要分卷。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ORG="${ORG:-hhxdn}"
REPO_NAME="${REPO_NAME:-volume-cutter}"
TAG="${TAG:-v1.0.0}"
REL_DIR="$ROOT/release"
DRY_RUN="${DRY_RUN:-0}"
REPLACE="${REPLACE:-0}"
VERSION="${APP_VERSION:-1.0.0}"

log() { printf '\033[36m[gh]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[warn]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

log "检查 ssh 认证"
# 注意：ssh -T 认证成功也返回退出码 1（GitHub 不提供 shell），set -o pipefail 会让整条管道判失败，
# 所以这里必须 || true 再交给 grep 判断，否则会误报"ssh 不通"。
{ ssh -o BatchMode=yes -o ConnectTimeout=10 -T git@github.com 2>&1 || true; } | grep -q "successfully authenticated" \
  || die "ssh 到 github 不通：确认已把公钥加到 GitHub（settings/keys）"

# 1) 远端 + 推送
cd "$ROOT"
if ! git remote get-url github >/dev/null 2>&1; then
  git remote add github "git@github.com:${ORG}/${REPO_NAME}.git"
  log "新增 remote github"
fi
if [ "$DRY_RUN" != "1" ]; then
  git push -u github HEAD:main
else
  log "[dry-run] git push github HEAD:main"
fi

# 2) Release + 附件
TOKEN="$(printf 'protocol=https\nhost=github.com\n\n' | git credential fill 2>/dev/null | sed -n 's/password=//p')"
[ -n "$TOKEN" ] || die "取不到 github token（钥匙串里要有 github.com 的凭据）"

python3 - "$ORG" "$REPO_NAME" "$TAG" "$REL_DIR" "$TOKEN" "$DRY_RUN" "$VERSION" "$REPLACE" <<'PY'
import hashlib, json, os, subprocess, sys, time, urllib.request

org, repo_name, tag, rel_dir, token, dry_run, version, replace = sys.argv[1:9]
dry_run = dry_run == "1"
API = "https://api.github.com"
UP = "https://uploads.github.com"
repo = f"{org}/{repo_name}"
H = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}

def call(method, url, data=None, headers=None, timeout=120):
    h = dict(H)
    if headers:
        h.update(headers)
    return urllib.request.urlopen(urllib.request.Request(url, data=data, headers=h, method=method), timeout=timeout)

def jget(url):
    return json.loads(call("GET", url).read())

# release（复用同 tag，避免重复创建）
rel = None
for x in jget(f"{API}/repos/{repo}/releases?per_page=30"):
    if x.get("tag_name") == tag:
        rel = x
        print(f"复用 release id={rel['id']}")
        break
if rel is None:
    body_path = os.path.join(os.path.dirname(rel_dir), "docs", "RELEASE_BODY.md")
    body = open(body_path, encoding="utf-8").read() if os.path.exists(body_path) else ""
    data = json.dumps({"tag_name": tag, "target_commitish": "main",
                       "name": f"音量剪辑器 {tag} (macOS x64 / arm64 / universal)",
                       "body": body, "draft": False, "prerelease": False}).encode()
    rel = json.loads(call("POST", f"{API}/repos/{repo}/releases", data=data,
                          headers={"Content-Type": "application/json"}).read())
    print(f"创建 release id={rel['id']} → {rel['html_url']}")
rel_id = rel["id"]

have = {a["name"]: a for a in jget(f"{API}/repos/{repo}/releases/{rel_id}/assets")}

pkgs = sorted(f for f in os.listdir(rel_dir) if f.endswith(".tar.xz"))
if not pkgs:
    sys.exit("release/ 下没有 tar.xz")

for pkg in pkgs:
    # 中文名 → GitHub 附件名；统一改成 ASCII 版本
    arch = pkg.split("-macos-")[-1].replace(".tar.xz", "") if "-macos-" in pkg else "x64"
    fname = f"volume-cutter-{version}-macos-{arch}.tar.xz"
    if fname in have:
        if replace != "1":
            print(f"跳过已存在附件 {fname}")
            continue
        aid = have[fname]["id"]
        if dry_run:
            print(f"[dry-run] 将删除旧资产 {fname} id={aid}")
        else:
            call("DELETE", f"{API}/repos/{repo}/releases/assets/{aid}")
            print(f"  已删除旧资产 {fname}，重新上传")
            del have[fname]
    src = os.path.join(rel_dir, pkg)
    sha = hashlib.sha256(open(src, "rb").read()).hexdigest()
    if dry_run:
        print(f"[dry-run] 将上传 {fname} {os.path.getsize(src)} bytes sha256={sha[:12]}…")
        continue
    t0 = time.time()
    url = f"{UP}/repos/{repo}/releases/{rel_id}/assets?name={fname}"
    # 大文件在 uploads.github.com 上偶发 408 超时（实测 98MB 那次），重试 3 次并把超时放到 2400s
    res = None
    for attempt in range(1, 4):
        try:
            res = json.loads(call("POST", url, data=open(src, "rb").read(),
                                  headers={"Content-Type": "application/octet-stream"},
                                  timeout=2400).read())
            break
        except Exception as e:
            print(f"  第 {attempt} 次上传失败：{e}")
            if attempt == 3:
                raise
    digest = (res.get("digest") or "").replace("sha256:", "")
    ok = digest == sha
    print(f"  上传 {fname} {res['size']} bytes {time.time()-t0:.0f}s "
          f"sha256 {'一致' if ok else '不一致！'}")
    if not ok:
        sys.exit(f"哈希不一致：local={sha} server={digest}")

print("附件现状：")
for a in jget(f"{API}/repos/{repo}/releases/{rel_id}/assets"):
    print(f"  - {a['name']} {a['size']} bytes {a.get('state')} {a.get('digest') or ''}")
PY

log "完成：https://github.com/${ORG}/${REPO_NAME}/releases/tag/${TAG}"
