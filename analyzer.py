#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""音量分析与区间分割核心。

两套分辨率各司其职：
  · 判定用 20ms 窗的 RMS（dBFS）——判断"是否静音"够用，也快
  · 显示用 0.25ms（4 个采样点）的峰值包络——波形能看到毫秒级细节

流程：
  1. ffmpeg 解码成 16kHz 单声道 PCM（不解视频，速度快）
  2. 峰值包络 -> 波形；20ms RMS -> 判定
  3. 阈值判定有声/静音，静音段两侧让出保留量 -> 待删除区间
  4. 合并区间、扣掉手动保留区间，输出 keep/delete 片段

性能：装了 numpy 走向量化计算；没装则退化为纯 Python 循环。
"""
import math
import os
import subprocess
import threading
from array import array
from typing import Dict, List, Tuple

from ffmpeg_bin import ffmpeg_exe

try:  # numpy 只是加速手段，不是硬依赖
    import numpy as np
    HAS_NUMPY = True
except Exception:  # noqa: BLE001
    np = None
    HAS_NUMPY = False

# 分析采样率：16k 足够画波形，解码又快
SR = 16000
# 判定窗 20ms（步长同窗长，50 帧/秒）
WIN_MS = 20.0
# 波形峰值包络的粒度：4 个采样点 = 0.25ms
PEAK_HOP = 4
PEAK_STEP = PEAK_HOP / float(SR)      # 每个包络点代表的秒数
DB_FLOOR = -90.0

DEFAULT_PARAMS = {
    "mode": "relative",       # relative=按人声响度相对判定；absolute=按绝对 dBFS
    "threshold_db": -35.0,    # absolute 模式下的阈值
    "delta_db": 20.0,         # relative 模式下"低于人声多少 dB"算静音
    "min_silence_ms": 300,    # 静音持续多久才处理
    "pre_keep_ms": 200,       # 静音起点后移（保留说话前的气口）
    "post_keep_ms": 250,      # 静音终点前移（保留尾音/余音）
    "min_cut_ms": 150,        # 删除区间短于此值不切（避免碎剪）
    "min_keep_ms": 200,       # 保留片段短于此值并入删除（避免抖动）
}


# ---------------------------------------------------------------- 解码
def decode_audio(path: str):
    """把任意媒体的音频解码为 16kHz 单声道 16bit PCM。"""
    cmd = [
        ffmpeg_exe(), "-v", "error", "-nostdin",
        "-i", path,
        "-vn", "-ac", "1", "-ar", str(SR),
        "-f", "s16le", "-",
    ]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        # 先判是否根本没有音轨：这类文件 ffmpeg 输出里没有任何音频流，给用户一句人话即可
        raw = proc.stderr.decode("utf-8", "ignore")
        low = raw.lower()
        if ("does not contain any stream" in low or "no stream" in low
                or "does not contain" in low or "output file is empty" in low):
            raise RuntimeError("这个视频没有音轨，没法按音量剪（请换带声音的视频）")
        # 其余情况压成一行短提示，避免把 ffmpeg 原始日志糊到界面上
        brief = ""
        for line in raw.strip().splitlines():
            line = line.strip()
            if line and not line.startswith("["):
                brief = line
                break
        if not brief:
            brief = raw.strip().splitlines()[-1].strip() if raw.strip() else "未知原因"
        raise RuntimeError("音频解码失败：" + brief[:90])
    if not proc.stdout:
        raise RuntimeError("这个视频没有音轨，没法按音量剪（请换带声音的视频）")
    if HAS_NUMPY:
        return np.frombuffer(proc.stdout, dtype=np.int16)
    data = array("h")
    data.frombytes(proc.stdout)
    return data


# ---------------------------------------------------------------- dB 包络（判定用）
def compute_db(raw) -> List[float]:
    """按 20ms 窗计算 RMS 并转 dBFS，返回 Python list（长度=帧数）。"""
    win = int(SR * WIN_MS / 1000.0)
    n = len(raw) // win
    if n == 0:
        return [DB_FLOOR]

    if HAS_NUMPY:
        block = raw[: n * win].reshape(n, win).astype(np.float32) / 32768.0
        rms = np.sqrt(np.mean(block * block, axis=1) + 1e-12)
        db = 20.0 * np.log10(np.maximum(rms, 1e-6))
        return np.clip(db, DB_FLOOR, 0.0).tolist()

    out = [0.0] * n
    mv = memoryview(raw)
    for i in range(n):
        base = i * win
        s = 0
        for v in mv[base:base + win]:
            s += v * v
        rms = (s / win) ** 0.5 / 32768.0
        if rms <= 1e-6:
            out[i] = DB_FLOOR
        else:
            out[i] = max(DB_FLOOR, min(0.0, 20.0 * math.log10(rms)))
    return out


# ---------------------------------------------------------------- 峰值包络（显示用）
def compute_peaks(raw):
    """按 0.25ms 采样出峰值包络，返回 (min 数组, max 数组, 点数)。"""
    n = len(raw) // PEAK_HOP
    if n == 0:
        return None, None, 0
    if HAS_NUMPY:
        blk = raw[: n * PEAK_HOP].reshape(n, PEAK_HOP)
        return blk.min(axis=1), blk.max(axis=1), n
    mn = array("h", bytes(2 * n))
    mx = array("h", bytes(2 * n))
    mv = memoryview(raw)
    for i in range(n):
        base = i * PEAK_HOP
        chunk = mv[base:base + PEAK_HOP]
        mn[i] = min(chunk)
        mx[i] = max(chunk)
    return mn, mx, n


def median3(db: List[float]) -> List[float]:
    """3 点中值滤波，去掉单帧毛刺。"""
    if len(db) < 3:
        return list(db)
    out = list(db)
    for i in range(len(db)):
        a = db[i - 1] if i > 0 else db[0]
        b = db[i]
        c = db[i + 1] if i + 1 < len(db) else db[-1]
        out[i] = sorted((a, b, c))[1]
    return out


def percentile(values: List[float], q: float) -> float:
    """取分位数（线性插值），替代 numpy.percentile。"""
    if not values:
        return DB_FLOOR
    s = sorted(values)
    if len(s) == 1:
        return s[0]
    pos = (len(s) - 1) * q / 100.0
    lo = int(pos)
    hi = min(lo + 1, len(s) - 1)
    frac = pos - lo
    return s[lo] * (1 - frac) + s[hi] * frac


# ---------------------------------------------------------------- 区间工具
def mask_to_runs(mask: List[bool]) -> List[Tuple[int, int]]:
    """布尔序列转成 [start, end) 的连续 True 区间列表。"""
    runs: List[Tuple[int, int]] = []
    start = None
    for i, v in enumerate(mask):
        if v and start is None:
            start = i
        elif not v and start is not None:
            runs.append((start, i))
            start = None
    if start is not None:
        runs.append((start, len(mask)))
    return runs


def close_mask(mask: List[bool], gap: int) -> List[bool]:
    """闭运算：把长度 < gap 的 False 空洞填成 True（词间换气不算静音）。"""
    if gap <= 0:
        return mask
    out = list(mask)
    for s, e in mask_to_runs([not v for v in mask]):
        if s > 0 and e < len(mask) and (e - s) < gap:
            for i in range(s, e):
                out[i] = True
    return out


def merge_ranges(ranges: List[Tuple[float, float]], min_gap: float = 0.0) -> List[Tuple[float, float]]:
    """合并重叠或间隔小于 min_gap 的区间。"""
    if not ranges:
        return []
    ranges = sorted(ranges)
    merged = [list(ranges[0])]
    for s, e in ranges[1:]:
        if s - merged[-1][1] < min_gap:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return [(s, e) for s, e in merged]


def subtract_ranges(base: List[Tuple[float, float]], cut: List[Tuple[float, float]]) -> List[Tuple[float, float]]:
    """从 base 区间中扣掉 cut 区间（用于"手动保留"）。"""
    if not cut:
        return base
    result: List[Tuple[float, float]] = []
    for s, e in base:
        pieces = [(s, e)]
        for cs, ce in cut:
            nxt = []
            for ps, pe in pieces:
                if ce <= ps or cs >= pe:
                    nxt.append((ps, pe))
                else:
                    if ps < cs:
                        nxt.append((ps, cs))
                    if ce < pe:
                        nxt.append((ce, pe))
            pieces = nxt
        result.extend(p for p in pieces if p[1] - p[0] > 1e-3)
    return result


# ---------------------------------------------------------------- 缓存
_CACHE: Dict[str, dict] = {}
_CACHE_LOCK = threading.Lock()


def load_audio(path: str) -> dict:
    """解码一次，同时算出判定用 dB 序列和显示用峰值包络，按文件缓存。"""
    st = os.stat(path)
    key = os.path.abspath(path)
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and hit["mtime"] == st.st_mtime and hit["size"] == st.st_size:
            return hit

    raw = decode_audio(path)
    duration = len(raw) / float(SR)
    db = median3(compute_db(raw))
    mn, mx, npk = compute_peaks(raw)
    entry = {
        "mtime": st.st_mtime, "size": st.st_size,
        "db": db, "duration": duration,
        "mn": mn, "mx": mx, "peaks": npk,
    }
    with _CACHE_LOCK:
        _CACHE[key] = entry
    return entry


def wave_slice(path: str, start: float, end: float, points: int = 1200) -> Dict:
    """取 [start,end) 区间的波形，聚合成 points 个点返回（dBFS）。"""
    e = load_audio(path)
    mn, mx, npk = e["mn"], e["mx"], e["peaks"]
    if not npk:
        return {"min": [], "max": [], "bucket": 0, "start": start, "end": end,
                "resolution_ms": 0}

    total = e["duration"]
    start = max(0.0, min(total, float(start)))
    end = max(start + 1e-4, min(total, float(end)))
    i0 = int(start / PEAK_STEP)
    i1 = min(npk, int(math.ceil(end / PEAK_STEP)))
    if i1 <= i0:
        i1 = min(npk, i0 + 1)
    span = i1 - i0
    points = max(1, min(int(points), 6000))
    k = max(1, span // points)           # 每个返回点覆盖多少个 0.25ms 包络点
    m = max(1, span // k)

    if HAS_NUMPY:
        a = mn[i0:i0 + m * k].reshape(m, k)
        b = mx[i0:i0 + m * k].reshape(m, k)
        lo = np.abs(a).max(axis=1).astype(np.float32)
        hi = np.abs(b).max(axis=1).astype(np.float32)
        lo_db = np.clip(20.0 * np.log10(np.maximum(lo, 1.0) / 32768.0), DB_FLOOR, 0.0)
        hi_db = np.clip(20.0 * np.log10(np.maximum(hi, 1.0) / 32768.0), DB_FLOOR, 0.0)
        mins = [round(float(v), 1) for v in lo_db]
        maxs = [round(float(v), 1) for v in hi_db]
    else:
        mins, maxs = [], []
        for j in range(m):
            base = i0 + j * k
            pl = ph = 0
            for t in range(base, min(base + k, npk)):
                v = mn[t]
                if v < 0:
                    v = -v
                if v > pl:
                    pl = v
                v = mx[t]
                if v > ph:
                    ph = v
            mins.append(round(max(DB_FLOOR, 20 * math.log10(max(pl, 1) / 32768.0)), 1))
            maxs.append(round(max(DB_FLOOR, 20 * math.log10(max(ph, 1) / 32768.0)), 1))

    return {
        "min": mins, "max": maxs,
        "bucket": (i1 - i0) * PEAK_STEP / max(1, len(mins)),
        "start": start, "end": end,
        "resolution_ms": round(PEAK_STEP * k * 1000.0, 3),
    }


# ---------------------------------------------------------------- 主分析
def analyze(path: str, params: Dict = None) -> Dict:
    """分析视频音量并给出片段划分（波形单独按视窗取）。"""
    p = dict(DEFAULT_PARAMS)
    forced_in = []
    if params:
        for k, v in params.items():
            if k == "forced_keep":
                forced_in = v or []
            elif k in p and v is not None:
                p[k] = v

    hop = WIN_MS / 1000.0
    e = load_audio(path)
    db, duration = e["db"], e["duration"]

    # 参考响度：取"有声帧"的 95 分位数，避免个别爆音拉高基准
    loud = [d for d in db if d > -60]
    ref_db = percentile(loud, 95) if loud else -60.0

    thr = ref_db - float(p["delta_db"]) if p["mode"] == "relative" else float(p["threshold_db"])
    thr = max(DB_FLOOR, min(0.0, thr))

    voiced = [d > thr for d in db]
    gap_frames = max(1, int(round((float(p["min_silence_ms"]) / 2.0) / 1000.0 / hop)))
    voiced = close_mask(voiced, gap_frames)

    pre = float(p["pre_keep_ms"]) / 1000.0
    post = float(p["post_keep_ms"]) / 1000.0
    min_cut = float(p["min_cut_ms"]) / 1000.0
    min_silence = float(p["min_silence_ms"]) / 1000.0

    raw_delete: List[Tuple[float, float]] = []
    for s_idx, e_idx in mask_to_runs([not v for v in voiced]):
        s = s_idx * hop
        en = min(duration, e_idx * hop)
        if en - s < min_silence:
            continue
        ds = s + pre
        de = en - post
        if de - ds < min_cut:
            continue
        raw_delete.append((ds, de))

    delete = merge_ranges(raw_delete, float(p["min_keep_ms"]) / 1000.0)

    forced = [(float(a), float(b)) for a, b in forced_in]
    delete = subtract_ranges(delete, forced)
    delete = [(s, en) for s, en in delete if en - s >= min_cut]

    min_keep = float(p["min_keep_ms"]) / 1000.0
    if delete:
        if delete[0][0] < min_keep:
            delete[0] = (0.0, delete[0][1])
        if duration - delete[-1][1] < min_keep:
            delete[-1] = (delete[-1][0], duration)

    segments = build_segments(duration, delete, forced)
    keeps = [(s["start"], s["end"]) for s in segments if s["kind"] == "keep"]
    kept = sum(en - s for s, en in keeps)

    return {
        "path": path,
        "duration": duration,
        "params": {k: v for k, v in p.items()},
        "threshold_db": thr,
        "ref_db": ref_db,
        "segments": segments,
        "stats": {
            "kept_seconds": kept,
            "removed_seconds": max(0.0, duration - kept),
            "keep_segments": len(keeps),
            "delete_segments": sum(1 for s in segments if s["kind"] == "delete"),
        },
    }


def build_segments(duration: float, delete: List[Tuple[float, float]], forced: List[Tuple[float, float]]) -> List[Dict]:
    """按所有边界点切分时间轴，再逐段判定 keep / delete / 手动保留。"""
    cuts = {0.0, duration}
    for s, en in delete:
        cuts.add(round(max(0.0, s), 4))
        cuts.add(round(min(duration, en), 4))
    for s, en in forced:
        cuts.add(round(max(0.0, s), 4))
        cuts.add(round(min(duration, en), 4))
    pts = sorted(cuts)

    def inside(t: float, ranges) -> bool:
        return any(s - 1e-3 <= t <= en + 1e-3 for s, en in ranges)

    segs: List[Dict] = []
    for i in range(len(pts) - 1):
        s, en = pts[i], pts[i + 1]
        if en - s <= 1e-4:
            continue
        mid = (s + en) / 2.0
        is_del = inside(mid, delete)
        kind = "delete" if is_del else "keep"
        flag = (not is_del) and inside(mid, forced)
        if segs and segs[-1]["kind"] == kind and segs[-1]["forced"] == flag:
            segs[-1]["end"] = en
        else:
            segs.append({"start": s, "end": en, "kind": kind, "forced": flag})
    return segs


if __name__ == "__main__":
    import json
    import sys

    if len(sys.argv) < 2:
        print("用法: python3 analyzer.py <video> [--abs -35] [--delta 20] [--wave 0 2]")
        sys.exit(1)
    args = sys.argv[1:]
    prm = {}
    if "--abs" in args:
        prm["mode"] = "absolute"
        prm["threshold_db"] = float(args[args.index("--abs") + 1])
    if "--delta" in args:
        prm["mode"] = "relative"
        prm["delta_db"] = float(args[args.index("--delta") + 1])
    res = analyze(args[0], prm)
    if "--wave" in args:
        i = args.index("--wave")
        w = wave_slice(args[0], float(args[i + 1]), float(args[i + 2]), 40)
        res["wave_sample"] = {"min": w["min"], "max": w["max"],
                              "resolution_ms": w["resolution_ms"]}
    print(json.dumps(res, ensure_ascii=False, indent=2)[:4000])