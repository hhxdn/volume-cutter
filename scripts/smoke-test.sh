#!/usr/bin/env bash
# 端到端自检：不点界面，把「ffmpeg → 分析 → 波形 → 缩略图 → 导出 → 成片校验」跑一遍并断言。
#
# 用法：
#   ./scripts/smoke-test.sh                         # 用 samples/speech_like.mp4
#   ./scripts/smoke-test.sh ~/Desktop/xxx.mp4       # 指定素材（长视频也能跑，只是慢）
#   ./scripts/smoke-test.sh --gui                   # 额外截一张 Electron 窗口图
#
# 断言清单：
#   1. 内置 ffmpeg 可执行、架构与当前机器匹配（arm64 机器上要求 arm64 原生）
#   2. /api/analyze 有段表，删+留时长≈总时长
#   3. /api/wave 整段点数正确，5ms 小窗仍可取到足够点（毫秒级不塌成一条线）
#   4. /api/thumb 返回 200
#   5. /api/export 真导出，进度推进到 done，成片时长≈保留时长（±0.5s），且含音频轨
#
# 两个必须记住的坑（脚本已处理）：
#   - server.py 的进程命令行是 ".../Python server.py"，pgrep -f "python3 server.py" 匹配不到，
#     用 lsof -ti tcp:<port> 才能杀干净；杀不干净会让测试打到旧进程上、结论全错。
#   - 端口被占时 server.py 会自动换端口（日志里能看到实际端口），所以脚本用随机端口 + 读日志兜底。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GUI=0
VIDEO="$ROOT/samples/speech_like.mp4"
for a in "$@"; do
  case "$a" in
    --gui) GUI=1 ;;
    *) [[ -f "$a" ]] && VIDEO="$a" ;;
  esac
done

PORT="${PORT:-$((8700 + RANDOM % 200))}"
LOG="/tmp/volcut-smoke-$PORT.log"
OUT="/tmp/volcut-smoke-out-$PORT.mp4"

info() { printf '\033[36m==>\033[0m %s\n' "$*"; }
bad()  { printf '\033[31m  ✗\033[0m %s\n' "$*"; }

cleanup() {
  lsof -ti "tcp:$PORT" 2>/dev/null | xargs kill -9 2>/dev/null || true
  rm -f "$LOG"
}
trap cleanup EXIT

[ -f "$VIDEO" ] || { echo "素材不存在：$VIDEO"; exit 2; }
info "素材 ${VIDEO}（$(ls -lh "$VIDEO" | awk '{print $5}')）"

info "启动 server.py（端口 ${PORT}）"
PORT="$PORT" nohup /usr/bin/python3 "$ROOT/server.py" > "$LOG" 2>&1 &
for _ in $(seq 1 60); do
  curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break
  sleep 0.25
done
if ! curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" | grep -q 200; then
  bad "服务起不来，日志："
  tail -20 "$LOG"
  exit 1
fi
printf '\033[32m  ✓\033[0m 服务可访问 http://127.0.0.1:%s\n' "$PORT"

info "跑接口断言"
RESULT=$(python3 - "$ROOT" "$PORT" "$VIDEO" "$OUT" <<'PY'
import json, os, platform, re, subprocess, sys, time, urllib.parse, urllib.request

root, port, video, out = sys.argv[1:5]
base = f"http://127.0.0.1:{port}"
p = f = 0
def ok(m):
    global p; p += 1; print(f"\033[32m  ✓\033[0m {m}")
def bad(m):
    global f; f += 1; print(f"\033[31m  ✗\033[0m {m}")

def post(path, payload, timeout=1800):
    req = urllib.request.Request(base + path, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read())
def get(path, timeout=600):
    return urllib.request.urlopen(base + path, timeout=timeout)

# ---- ffmpeg ----
ff = os.path.join(root, "bin", "ffmpeg-arm64" if platform.machine() == "arm64" else "ffmpeg")
if os.access(ff, os.X_OK):
    out_s = subprocess.run([ff, "-version"], capture_output=True, text=True).stdout.splitlines()
    ok(f"内置 ffmpeg {os.path.basename(ff)} → {out_s[0] if out_s else '无输出'}")
    kind = subprocess.run(["file", "-b", ff], capture_output=True, text=True).stdout
    want = "arm64" if platform.machine() == "arm64" else "x86_64"
    (ok if want in kind else bad)(f"ffmpeg 架构匹配当前机器（{want}）")
else:
    bad(f"缺少可执行 {ff}")

# ---- analyze ----
t0 = time.time()
res = post("/api/analyze", {"path": video, "params": {
    "mode": "relative", "delta_db": 20, "min_silence_ms": 300,
    "pre_keep_ms": 200, "post_keep_ms": 250, "min_cut_ms": 150, "min_keep_ms": 200}})
dur, st = res["duration"], res["stats"]
ok(f"分析 {time.time()-t0:.1f}s：时长 {dur:.2f}s 参考 {res['ref_db']:.1f}dBFS 阈值 {res['threshold_db']:.1f}dB")
total = st["kept_seconds"] + st["removed_seconds"]
if st["keep_segments"] + st["delete_segments"] > 0:
    ok(f"段表 keep {st['keep_segments']} / delete {st['delete_segments']}，保留 {st['kept_seconds']:.2f}s")
else:
    bad("段表为空")
(ok if abs(total - dur) < 0.6 else bad)(f"删+留合计 {total:.2f}s ≈ 总时长 {dur:.2f}s")

# ---- wave ----
q = urllib.parse.quote(video)
w = json.loads(get(f"/api/wave?path={q}&start=0&end={dur}&points=2400").read())
pts = len(w["max"])
eq = len(w["min"]) == pts
# 服务端会按 PEAK_HOP(4ms) 的整桶数对齐，实际点数与请求不必严格相等，允许 ±20%
(ok if eq and abs(pts - 2400) <= 480 else bad)(f"整段波形 {pts} 点（请求 2400），min/max 等长={eq}")
w2 = json.loads(get(f"/api/wave?path={q}&start=1.0&end=1.05&points=800").read())
(ok if len(w2["max"]) >= 100 else bad)(f"5ms 视窗取到 {len(w2['max'])} 点（毫秒级分辨率可用）")

# ---- thumb ----
code = get(f"/api/thumb?path={q}&t=1&w=96").status
(ok if code == 200 else bad)(f"/api/thumb HTTP {code}")

# ---- export ----
keeps = [(s["start"], s["end"]) for s in res["segments"] if s["kind"] in ("keep", "forced")]
if keeps:
    exp = post("/api/export", {"path": video, "keeps": keeps, "out": out,
                               "encoder": "libx264", "crf": 20})
    job, pct, prog = exp["job"], 0, {}
    for _ in range(1200):
        prog = json.loads(get(f"/api/progress?job={job}").read())
        pct = prog.get("pct", 0)
        if prog.get("done") or prog.get("error"):
            break
        time.sleep(0.5)
    if prog.get("error"):
        bad(f"导出失败：{prog['error']}")
    else:
        ok(f"导出完成 {pct}% → {exp['out']}")
        meta = subprocess.run([ff, "-hide_banner", "-i", out], capture_output=True, text=True).stderr
        (ok if "Audio:" in meta else bad)("成片含音频轨")
        m = re.search(r"Duration: (\d+):(\d+):(\d+\.\d+)", meta)
        real = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3)) if m else -1
        expect = sum(e - s for s, e in keeps)
        (ok if abs(real - expect) < 0.5 else bad)(f"成片时长 {real:.2f}s ≈ 保留 {expect:.2f}s")

print(f"__RESULT__ {p} {f}")
PY
) || true
echo "$RESULT"
PASSN=$(echo "$RESULT" | sed -n 's/__RESULT__ \([0-9]*\) \([0-9]*\)/\1/p')
FAILN=$(echo "$RESULT" | sed -n 's/__RESULT__ \([0-9]*\) \([0-9]*\)/\2/p')
PASSN=${PASSN:-0}; FAILN=${FAILN:-1}

[ -f "$OUT" ] && printf '\033[32m  ✓\033[0m 成片文件存在 %s\n' "$(ls -lh "$OUT" | awk '{print $5}')" || bad "成片不存在"

if [ "$GUI" = "1" ]; then
  info "Electron 截图自检"
  APP="$ROOT/dist/音量剪辑器-darwin-x64/音量剪辑器.app"
  [ "$(uname -m)" = "arm64" ] && APP="$ROOT/dist-arm64/音量剪辑器-darwin-arm64/音量剪辑器.app"
  if [ -d "$APP" ]; then
    pkill -f "音量剪辑器.app/Contents/MacOS" 2>/dev/null || true
    SHOT=/tmp/volcut-smoke-gui.png OPEN="$VIDEO" SHOT_DELAY=6000 \
      "$APP/Contents/MacOS/音量剪辑器" > /tmp/volcut-smoke-gui.log 2>&1 || true
    if [ -f /tmp/volcut-smoke-gui.png ]; then
      printf '\033[32m  ✓\033[0m 截图 %s\n' "$(/usr/bin/sips -g pixelWidth -g pixelHeight /tmp/volcut-smoke-gui.png | tail -2 | tr '\n' ' ')"
      PASSN=$((PASSN+1))
    else
      bad "截图失败，看 /tmp/volcut-smoke-gui.log"
      FAILN=$((FAILN+1))
    fi
  else
    bad "没有打包产物，先跑 ./scripts/build-macos.sh"
    FAILN=$((FAILN+1))
  fi
fi

rm -f "$OUT"
echo
printf '自检结束：pass=%s fail=%s\n' "$PASSN" "$FAILN"
[ "$FAILN" -eq 0 ] || exit 1
