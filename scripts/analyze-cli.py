#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""音量分析命令行入口：不打开 GUI，直接跑出删/留段表，用于回归与批处理。

为什么单独做一个 CLI：
  Electron 里点一遍太慢，也没法进 CI。这个脚本直接复用 analyzer.analyze 的同一套算法，
  能对同一份素材比对参数改动前后的段表差异（例：留白 200/250 → 500/500 时首段是否还在删）。

用法：
  python3 scripts/analyze-cli.py video.mp4
  python3 scripts/analyze-cli.py video.mp4 --delta-db 12 --pre 300 --post 300
  python3 scripts/analyze-cli.py video.mp4 --mode absolute --threshold-db -30
  python3 scripts/analyze-cli.py video.mp4 --keep 12.0 18.5 --keep 20 24   # 指定强制保留区间（秒）
  python3 scripts/analyze-cli.py video.mp4 --json out.json --wave wave.csv
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import analyzer  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser(description="按音量分析视频，输出删/留段表")
    ap.add_argument("video", help="视频路径")
    ap.add_argument("--mode", choices=["relative", "absolute"], default="relative",
                    help="relative=相对响度（推荐，自动适配录音电平）；absolute=绝对 dBFS")
    ap.add_argument("--delta-db", type=float, default=20.0, help="相对模式下低于参考响度多少 dB 算安静")
    ap.add_argument("--threshold-db", type=float, default=-35.0, help="绝对模式阈值 dBFS")
    ap.add_argument("--min-silence", type=float, default=300.0, help="最短静音毫秒（短于此不算删）")
    ap.add_argument("--pre", type=float, default=200.0, help="切点前保留毫秒（防割裂）")
    ap.add_argument("--post", type=float, default=250.0, help="切点后保留毫秒")
    ap.add_argument("--min-cut", type=float, default=150.0, help="单段最短删除毫秒（太短的合并掉）")
    ap.add_argument("--min-keep", type=float, default=200.0, help="单段最短保留毫秒（避免碎段）")
    ap.add_argument("--keep", nargs=2, type=float, action="append", default=[],
                    metavar=("START", "END"), help="强制保留区间（秒），可重复")
    ap.add_argument("--json", dest="json_out", help="把完整结果写到这个文件")
    ap.add_argument("--wave", dest="wave_out", help="把波形 min/max(dBFS) 导出为 CSV")
    ap.add_argument("--points", type=int, default=2400, help="--wave 输出的点数")
    args = ap.parse_args()

    params = {
        "mode": args.mode,
        "delta_db": args.delta_db,
        "threshold_db": args.threshold_db,
        "min_silence_ms": args.min_silence,
        "pre_keep_ms": args.pre,
        "post_keep_ms": args.post,
        "min_cut_ms": args.min_cut,
        "min_keep_ms": args.min_keep,
        "forced_keep": args.keep,
    }
    try:
        res = analyzer.analyze(args.video, params)
    except RuntimeError as e:
        print(f"分析失败：{e}", file=sys.stderr)
        return 2

    st = res["stats"]
    print(f"文件     {os.path.basename(args.video)}")
    print(f"时长     {res['duration']:.3f}s   参考响度 {res['ref_db']:.1f} dBFS   阈值 {res['threshold_db']:.1f} dB")
    print(f"结果     保留 {st['kept_seconds']:.2f}s / 删除 {st['removed_seconds']:.2f}s"
          f"   段数: keep {st['keep_segments']} / delete {st['delete_segments']}")
    print("段表（start-end 秒）:")
    for s in res["segments"]:
        tag = {"keep": "保留", "delete": "删除", "forced": "救回"}.get(s["kind"], s["kind"])
        print(f"  {tag}  {s['start']:8.3f} → {s['end']:8.3f}   ({s['end']-s['start']:.3f}s)")

    if args.json_out:
        with open(args.json_out, "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False, indent=2)
        print(f"JSON 已写 {args.json_out}")

    if args.wave_out:
        w = analyzer.wave_slice(args.video, 0.0, res["duration"], points=args.points)
        with open(args.wave_out, "w", encoding="utf-8") as f:
            f.write("t,min_db,max_db\n")
            n = len(w["max"])
            step = res["duration"] / max(1, n)
            for i in range(n):
                f.write(f"{i*step:.4f},{w['min'][i]:.2f},{w['max'][i]:.2f}\n")
        print(f"波形 CSV 已写 {args.wave_out}（{n} 点）")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
