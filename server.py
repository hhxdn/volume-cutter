#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地服务：提供网页 UI、视频流、音量分析和导出剪辑。

启动后自动打开浏览器 http://127.0.0.1:8765
"""
import json
import mimetypes
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from analyzer import DEFAULT_PARAMS, analyze, wave_slice
from ffmpeg_bin import ffmpeg_exe

BASE = os.path.dirname(os.path.abspath(__file__))
UI_DIR = os.path.join(BASE, "ui")
PORT = int(os.environ.get("PORT", "8765"))

# 导出任务表：job_id -> {pct, done, error, out, log, started}
JOBS = {}
JOBS_LOCK = threading.Lock()

REFERENCE = 1  # 占位，保持命名清晰

# ------------------------------------------------------------------ 缩略图
THUMB_CACHE = {}
THUMB_LOCK = threading.Lock()
THUMB_SEM = threading.Semaphore(3)  # 同时最多 3 个 ffmpeg，避免并发把机器压趴


def grab_thumb(src, t, w=96):
    """用 ffmpeg 抽一帧画成 JPEG，按 (文件, 取整到 0.1s 的时间, 宽) 缓存。"""
    key = (src, round(float(t), 1), int(w))
    with THUMB_LOCK:
        hit = THUMB_CACHE.get(key)
    if hit:
        return hit
    cmd = [ffmpeg_exe(), "-hide_banner", "-nostdin", "-loglevel", "error",
           "-threads", "1", "-ss", "%.3f" % max(0.0, float(t)), "-i", src,
           "-frames:v", "1", "-vf", "scale=%d:-2" % int(w),
           "-f", "mjpeg", "-q:v", "6", "pipe:1"]
    with THUMB_SEM:
        proc = subprocess.run(cmd, capture_output=True, timeout=20)
    data = proc.stdout if proc.returncode == 0 else b""
    if data:
        with THUMB_LOCK:
            if len(THUMB_CACHE) > 900:
                THUMB_CACHE.clear()
            THUMB_CACHE[key] = data
    return data


# ------------------------------------------------------------------ 导出
def build_filter_graph(keeps):
    """生成 filter_complex 图：逐段 trim 后 concat。返回 (图字符串, 脚本路径或None)。"""
    lines = []
    n = len(keeps)
    for i, (s, e) in enumerate(keeps):
        # 视频段：截取后把时间戳归零
        lines.append(f"[0:v]trim=start={s:.4f}:end={e:.4f},setpts=PTS-STARTPTS[v{i}]")
        # 音频段：与视频同区间，严格对齐，避免音画错位
        lines.append(f"[0:a]atrim=start={s:.4f}:end={e:.4f},asetpts=PTS-STARTPTS[a{i}]")
    pairs = "".join(f"[v{i}][a{i}]" for i in range(n))
    lines.append(f"{pairs}concat=n={n}:v=1:a=1[outv][outa]")
    return ";\n".join(lines)


def run_export(job_id, src, out, keeps, encoder="libx264", crf=20):
    """后台线程：执行 ffmpeg 合成，实时更新进度。"""
    job = JOBS[job_id]
    tmpdir = tempfile.mkdtemp(prefix="volcut_")
    script = os.path.join(tmpdir, "filter.txt")
    try:
        total = sum(e - s for s, e in keeps)
        job["total"] = total

        # 全部保留且只有一段 → 直接复制，不重编码（无损、秒出）
        dur_probe = job.get("duration") or 0
        if len(keeps) == 1 and dur_probe and (keeps[0][1] - keeps[0][0]) >= dur_probe - 0.08:
            shutil.copy2(src, out)
            job.update(pct=100.0, done=True, log="整段保留，已直接复制原文件")
            return

        graph = build_filter_graph(keeps)
        with open(script, "w", encoding="utf-8") as f:
            f.write(graph)

        # 不同 ffmpeg 版本的 filter 脚本参数写法不同，逐个尝试
        variants = [
            ["-/filter_complex", script],               # ffmpeg 7+ 新写法
            ["-filter_complex_script", script],         # ffmpeg 4~6
            ["-filter_complex", graph],                 # 兜底：直接内联
        ]
        code, err_lines = 1, []
        for vf in variants:
            if vf[0] == "-filter_complex" and len(graph) > 100000:
                continue                                 # 内联过长会超命令行上限
            cmd = [
                ffmpeg_exe(), "-y", "-hide_banner", "-nostdin", "-loglevel", "error",
                "-i", src, *vf,
                "-map", "[outv]", "-map", "[outa]",
            ]
            if encoder == "videotoolbox":
                cmd += ["-c:v", "h264_videotoolbox", "-b:v", "8M", "-tag:v", "avc1"]
            else:
                cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf)]
            cmd += [
                "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k",
                "-movflags", "+faststart",
                "-avoid_negative_ts", "make_zero",
                "-progress", "pipe:1", "-nostats",
                out,
            ]
            job["cmd"] = " ".join(cmd)
            code, err_lines = run_ffmpeg(cmd, job, total)
            if code == 0:
                break
            text = "\n".join(err_lines)
            if "Unrecognized option" in text or "not found" in text:
                continue                                 # 换下一种写法重试
            break

        if code != 0:
            # 用户点了取消：不留半成品文件，也给一句人话，而不是把 ffmpeg 的退出码甩出去
            if job.get("cancelled"):
                try:
                    if os.path.exists(out):
                        os.remove(out)
                except Exception:
                    pass
                job.update(done=True, error="已取消导出")
            else:
                job.update(error="ffmpeg 退出码 %d\n%s" % (code, "\n".join(err_lines[-6:])))
        else:
            # 取消点得太晚、ffmpeg 其实已经跑完：以完整成片为准，别报"已取消"又留着文件
            job["cancelled"] = False
            job.update(pct=100.0, done=True, out=out, log="导出完成", error=None)
    except Exception as exc:  # noqa: BLE001
        job.update(error=str(exc))
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
        job["finished"] = time.time()


def run_ffmpeg(cmd, job, total):
    """执行 ffmpeg 并解析 -progress 输出，返回 (退出码, 错误行列表)。"""
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
    )
    job["proc"] = proc
    err_lines = []
    for line in proc.stdout:
        line = line.strip()
        if not line:
            continue
        if "=" in line:
            key, _, val = line.partition("=")
            if key in ("out_time_us", "out_time_ms") and val.isdigit() and total > 0:
                t = int(val) / 1e6
                job["pct"] = max(0.0, min(99.0, t / total * 100.0))
                job["elapsed"] = round(time.time() - job["started"], 1)
                # 别让日志一直停在"启动中…"，导出期间显示正在做什么
                job["log"] = "正在编码 %.0f%%（%.1fs / %.1fs）" % (job["pct"], t, total)
            elif key == "progress" and val == "end":
                job["pct"] = 100.0
        else:
            err_lines.append(line)
            job["log"] = "\n".join(err_lines[-6:])
    code = proc.wait()
    job["proc"] = None
    return code, err_lines


# ------------------------------------------------------------------ HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "VolCut/1.0"

    def log_message(self, fmt, *args):  # 静默访问日志，避免刷屏
        pass

    # ---------- 基础响应
    def json_resp(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def err(self, msg, code=400):
        self.json_resp({"ok": False, "error": msg}, code)

    def file_resp(self, path, ctype=None):
        if not os.path.isfile(path):
            self.err("文件不存在: " + path, 404)
            return
        ctype = ctype or mimetypes.guess_type(path)[0] or "application/octet-stream"
        size = os.path.getsize(path)
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        partial = False
        if rng and rng.startswith("bytes="):
            spec = rng[6:].split(",")[0]
            a, _, b = spec.partition("-")
            try:
                if a:
                    start = int(a)
                    if b:
                        end = min(int(b), size - 1)
                elif b:                     # bytes=-N 取尾部
                    start = max(0, size - int(b))
                    end = size - 1
                partial = True
            except ValueError:
                start, end = 0, size - 1
        if start >= size:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.end_headers()
            return
        length = end - start + 1
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        try:
            with open(path, "rb") as f:
                f.seek(start)
                left = length
                while left > 0:
                    chunk = f.read(min(262144, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    # ---------- GET
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path in ("/", "/index.html"):
            return self.file_resp(os.path.join(UI_DIR, "index.html"), "text/html; charset=utf-8")
        if path.startswith("/static/"):
            name = os.path.basename(path)
            return self.file_resp(os.path.join(UI_DIR, name))
        if path == "/api/media":
            target = qs.get("path", [""])[0]
            return self.file_resp(target)
        if path == "/api/wave":
            # 按当前视窗取毫秒级峰值包络，前端缩放/平移时反复调用
            target = qs.get("path", [""])[0]
            if not os.path.isfile(target):
                return self.err("文件不存在: " + target, 404)
            try:
                start = float(qs.get("start", ["0"])[0])
                end = float(qs.get("end", ["0"])[0])
                pts = int(float(qs.get("points", ["1200"])[0]))
                return self.json_resp({"ok": True, **wave_slice(target, start, end, pts)})
            except Exception as exc:  # noqa: BLE001
                return self.err(str(exc))
        if path == "/api/thumb":
            # 时间线上的胶片缩略图：按时间点抽一帧
            target = qs.get("path", [""])[0]
            if not os.path.isfile(target):
                return self.err("文件不存在: " + target, 404)
            try:
                data = grab_thumb(target, float(qs.get("t", ["0"])[0]), int(float(qs.get("w", ["96"])[0])))
                if not data:
                    return self.err("取帧失败", 500)
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "public, max-age=600")
                self.end_headers()
                self.wfile.write(data)
                return None
            except Exception as exc:  # noqa: BLE001
                return self.err(str(exc))
        if path == "/api/progress":
            job = JOBS.get(qs.get("job", [""])[0])
            if not job:
                return self.err("任务不存在", 404)
            return self.json_resp({"ok": True, **{k: job.get(k) for k in
                                                  ("pct", "done", "error", "out", "log", "elapsed", "total")}})
        return self.err("not found", 404)

    # ---------- POST
    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            return self.err("请求体不是合法 JSON")

        if parsed.path == "/api/pick":
            return self.json_resp({"ok": True, "path": pick_file()})

        if parsed.path == "/api/analyze":
            src = payload.get("path") or ""
            if not os.path.isfile(src):
                return self.err("文件不存在: " + src)
            try:
                t0 = time.time()
                params = payload.get("params") or {}
                res = analyze(src, params)
                res["ok"] = True
                res["cost_ms"] = int((time.time() - t0) * 1000)
                return self.json_resp(res)
            except Exception as exc:  # noqa: BLE001
                return self.err(str(exc))

        if parsed.path == "/api/export":
            src = payload.get("path") or ""
            if not os.path.isfile(src):
                return self.err("文件不存在: " + src)
            keeps = normalize_keeps(payload.get("keeps") or [])
            if not keeps:
                return self.err("没有任何保留片段")
            out = payload.get("out") or default_out(src)
            # 用户手填路径可能不带后缀，补成 .mp4，否则系统不认这个文件、也打不开
            if not os.path.splitext(out)[1]:
                out = out.rstrip("/") + ".mp4"
            os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
            job_id = uuid.uuid4().hex[:12]
            with JOBS_LOCK:
                JOBS[job_id] = {
                    "pct": 0.0, "done": False, "error": None, "out": out,
                    "log": "启动中…", "started": time.time(),
                    "duration": payload.get("duration"),
                }
            threading.Thread(
                target=run_export,
                args=(job_id, src, out, keeps, payload.get("encoder", "libx264"),
                      int(payload.get("crf", 20))),
                daemon=True,
            ).start()
            return self.json_resp({"ok": True, "job": job_id, "out": out})

        if parsed.path == "/api/cancel":
            job_id = payload.get("job") or ""
            job = JOBS.get(job_id) or {}
            proc = job.get("proc")
            if proc and proc.poll() is None:
                # 先立标记再杀进程：主线程拿到退出码时会先看这个标记，
                # 反过来的话会被误判成"ffmpeg 退出码 -9"这种对用户没意义的报错
                job["cancelled"] = True
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except Exception:
                    proc.kill()
                job.update(done=True, error="已取消导出")
            elif job:
                job["cancelled"] = True
                job.update(done=True, error="已取消导出")
            return self.json_resp({"ok": True})

        if parsed.path == "/api/reveal":
            target = payload.get("path") or ""
            if target:
                subprocess.run(["open", "-R", target])
            return self.json_resp({"ok": True})

        return self.err("not found", 404)


# ------------------------------------------------------------------ 工具
def normalize_keeps(keeps):
    """清洗前端传来的保留区间：转 float、排序、合并重叠、丢掉过短片段。"""
    clean = []
    for item in keeps:
        try:
            s, e = float(item[0]), float(item[1])
        except Exception:
            continue
        if e - s < 0.03:
            continue
        clean.append((max(0.0, s), e))
    clean.sort()
    merged = []
    for s, e in clean:
        if merged and s <= merged[-1][1] + 1e-3:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        else:
            merged.append((s, e))
    return merged


def default_out(src):
    root, ext = os.path.splitext(src)
    return f"{root}_已剪辑{ext or '.mp4'}"


def pick_file():
    """调用 macOS 原生选择框，返回 POSIX 路径。"""
    script = (
        'set f to choose file with prompt "选择要处理的视频"\n'
        'return POSIX path of f'
    )
    try:
        out = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=300)
        if out.returncode != 0:
            return None
        return out.stdout.strip() or None
    except Exception:
        return None


def main():
    if not os.path.isfile(ffmpeg_exe()):
        print("未找到 ffmpeg", file=sys.stderr)
        sys.exit(1)
    # Electron 拉起时传入父进程 PID：父进程一消失就自杀，避免留下孤儿服务
    parent_pid = os.environ.get("VOLCUT_PARENT_PID")

    def watch_parent():
        while True:
            time.sleep(1.5)
            if parent_pid and os.getppid() != int(parent_pid if parent_pid.isdigit() else 0):
                try:
                    os._exit(0)
                except Exception:
                    pass

    if parent_pid:
        threading.Thread(target=watch_parent, daemon=True).start()

    # 端口被占用时自动往后找，避免"地址已使用"直接挂掉
    srv = None
    port = PORT
    for offset in range(0, 12):
        try:
            srv = ThreadingHTTPServer(("127.0.0.1", PORT + offset), Handler)
            port = PORT + offset
            break
        except OSError:
            continue
    if srv is None:
        print("端口 %d~%d 都被占用，请设置环境变量 PORT 换一个" % (PORT, PORT + 11), file=sys.stderr)
        sys.exit(1)
    url = f"http://127.0.0.1:{port}/"
    print(f"音量剪辑器已启动: {url}")
    # Electron 外壳里不需要自己开浏览器
    if not os.environ.get("VOLCUT_NO_BROWSER"):
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()