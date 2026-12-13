#!/usr/bin/env bash
# 把 volume-cutter 发布到 Gitee 发行版（Release）。
#
# 用法：
#   ./scripts/publish-gitee.sh                 # 默认 tag v1.0.0，自动建/复用 release
#   TAG=v1.0.1 ./scripts/publish-gitee.sh
#   DRY_RUN=1 ./scripts/publish-gitee.sh       # 只打印将要做什么
#   REPLACE=1 ./scripts/publish-gitee.sh       # 同名附件已存在时先删旧再传（同版本重发包用）
#
# 前提：
#   1. 已经 ./scripts/build-macos.sh 生成 release/*.tar.xz；
#   2. 当前目录能 `git credential fill` 出 gitee 的 access_token（macOS 钥匙串里有）；
#   3. 仓库已在 gitee 组织下（本脚本默认 hhxdn/volume-cutter，可用 REPO= 覆盖）。
#
# 关键限制（实测）：
#   - Gitee 发行版附件单文件上限 100 MB（超过直接 400「文件大小已超出限制」）；
#   - 所以 >100MB 的包（universal 154MB）必须 split 分卷，下载方用 cat 合并；
#   - 附件名支持中文，但为了脚本稳健这里沿用本地文件名。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="${REPO:-hhxdn/volume-cutter}"
TAG="${TAG:-v1.0.0}"
NAME="音量剪辑器 ${TAG} (macOS x64 / arm64 / universal)"
REL_DIR="$ROOT/release"
DRY_RUN="${DRY_RUN:-0}"
REPLACE="${REPLACE:-0}"   # =1 时同名附件先删旧再传（同版本重发）
ATTACH_LIMIT=99500000   # 单文件上限（实测 97.5MB 能过、100MB 硬限）；超过才分卷
VERSION="${APP_VERSION:-1.0.0}"

log() { printf '\033[36m[publish]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

[ -d "$REL_DIR" ] || die "没有 release 目录，先跑 ./scripts/build-macos.sh"
shopt -s nullglob
PKGS=("$REL_DIR"/*.tar.xz)
[ ${#PKGS[@]} -gt 0 ] || die "release/ 下没有 tar.xz 产物"

TOKEN="$(printf 'protocol=https\nhost=gitee.com\n\n' | git credential fill 2>/dev/null | sed -n 's/password=//p')"
[ -n "$TOKEN" ] || die "取不到 gitee token：先在钥匙串里存好 gitee 凭据（或 git push 一次让它记住）"

python3 - "$REPO" "$TAG" "$NAME" "$REL_DIR" "$TOKEN" "$DRY_RUN" "$ATTACH_LIMIT" "$VERSION" "$REPLACE" <<'PY'
import json, os, subprocess, sys, time, urllib.parse, urllib.request, uuid

repo, tag, name, rel_dir, token, dry_run, limit, version, replace = sys.argv[1:10]
limit = int(limit); dry_run = dry_run == "1"
BASE = "https://gitee.com/api/v5"
api = lambda p: f"{BASE}{p}"
tok = urllib.parse.quote(token)

def req(method, path, data=None, headers=None, timeout=300):
    r = urllib.request.Request(api(path), data=data, method=method,
                               headers=headers or {"Content-Type": "application/json"})
    return urllib.request.urlopen(r, timeout=timeout)

def get_json(path):
    return json.loads(req("GET", path).read())

def ensure_release():
    # 先找已有 release：同 tag 重复跑不会建出第二个发行版
    try:
        rels = get_json(f"/repos/{repo}/releases?access_token={tok}")
        for r in rels:
            if r.get("tag_name") == tag:
                print(f"复用已有 release id={r['id']}")
                return r
    except Exception as e:
        print("查询 release 失败（可能是首次）：", e)
    body = json.dumps({"tag_name": tag, "name": name, "target_commitish": "main",
                       "prerelease": False,
                       "body": open(os.path.join(os.path.dirname(rel_dir), "docs", "RELEASE_BODY.md"), encoding="utf-8").read()
                       if os.path.exists(os.path.join(os.path.dirname(rel_dir), "docs", "RELEASE_BODY.md")) else ""}).encode()
    r = json.loads(req("POST", f"/repos/{repo}/releases?access_token={tok}", data=body).read())
    print(f"创建 release id={r['id']} tag={tag}")
    return r

def existing_assets(rel_id):
    return {a["name"]: a for a in get_json(f"/repos/{repo}/releases/{rel_id}/attach_files?access_token={tok}")}

def upload(rel_id, path, fname):
    size = os.path.getsize(path)
    b = "----vc" + uuid.uuid4().hex
    head = (f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="{fname}"\r\n'
            f'Content-Type: application/octet-stream\r\n\r\n').encode()
    body = head + open(path, "rb").read() + f"\r\n--{b}--\r\n".encode()
    t0 = time.time()
    j = json.loads(req("POST", f"/repos/{repo}/releases/{rel_id}/attach_files?access_token={tok}",
                       data=body,
                       headers={"Content-Type": f"multipart/form-data; boundary={b}"},
                       timeout=1500).read())
    print(f"  ok {fname} {j.get('size')} bytes  {time.time()-t0:.0f}s")

rel = ensure_release()
rel_id = rel["id"]
have = existing_assets(rel_id)

for pkg in sorted(os.listdir(rel_dir)):
    if not pkg.endswith(".tar.xz"):
        continue
    path = os.path.join(rel_dir, pkg)
    size = os.path.getsize(path)
    chunks = []
    if size <= limit:
        chunks = [(path, pkg)]
    else:
        # 分卷：part1/part2… 每卷 < limit，下载方 cat 合并
        part = os.path.join(rel_dir, pkg + ".part")
        subprocess.run(["split", "-b", str(limit), path, part], check=True)
        parts = sorted(f for f in os.listdir(rel_dir) if f.startswith(pkg + ".part"))
        for i, p in enumerate(parts, 1):
            chunks.append((os.path.join(rel_dir, p), f"{pkg}.part{i}"))
    for src, fname in chunks:
        if fname in have:
            if replace != "1":
                print(f"  跳过已存在附件 {fname}")
                continue
            aid = have[fname]["id"]
            if dry_run:
                print(f"  [dry-run] 将删除旧附件 {fname} id={aid}")
            else:
                req("DELETE", f"/repos/{repo}/releases/{rel_id}/attach_files/{aid}?access_token={token}")
                print(f"  已删除旧附件 {fname}，重新上传")
                del have[fname]
        if dry_run:
            print(f"  [dry-run] 将上传 {fname} ({os.path.getsize(src)} bytes)")
            continue
        try:
            upload(rel_id, src, fname)
        except Exception as e:
            # 实测：超 100MB 硬限会 400；此处兜底自动分卷，避免整批失败
            msg = str(e)
            if "100 MB" not in msg and "大小" not in msg:
                raise
            print(f"  {fname} 被 100MB 硬限拒绝，自动分卷重传")
            part = src + ".part"
            subprocess.run(["split", "-b", str(limit), src, part], check=True)
            for i, p in enumerate(sorted(f for f in os.listdir(rel_dir) if f.startswith(os.path.basename(part))), 1):
                up_name = f"{fname}.part{i}"
                if up_name in have:
                    print(f"  跳过已存在附件 {up_name}")
                    continue
                upload(rel_id, os.path.join(rel_dir, p), up_name)

print("附件现状：")
for n, a in existing_assets(rel_id).items():
    print(f"  - {n}  {a['size']} bytes")
PY

log "完成：https://gitee.com/${REPO}/releases/tag/${TAG}"
