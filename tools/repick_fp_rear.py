"""repick_fp_rear.py - 车尾贴图重挑: 按前轮探头量测优先平视后方视角.

背景: 用户实测"前方的车转弯时,前轮看上去是浮空的"——根源是部分车尾候选为
俯视 3/4 视角(前轮胎顶从后轮上方探出、底部被车身遮住 → 悬空黑盘)，
平视后方视角(前轮完全藏在后轮后)无此问题。本脚本从已下载的
assets/raw_fp/ 候选里按量测重挑 6 色车尾，不改图、不占 GPU。

量测:
- front_peek: 车体上侧带(y 12%-48%)左右侧条(x 各 24%)内暗色(轮胎黑)占比
  ——前轮胎从后轮上方探头 → 该区出现暗色块 → 占比高 = 俯视探头 = 差。
- asym: alpha 左右半逐行宽差总和/总面积 ——3/4 视角车斜置 → 不对称高 = 差。
- 复用 process_assets._extract_scenery 量测抠图后成品(与 QA 判据对齐)，
  叠加青残留/覆盖率惩罚(同 gen_scenery.score_candidate 思路)。

用法:
- python repick_fp_rear.py            # 重挑 6 色车尾并写 .fp_picks.json
- python repick_fp_rear.py --report   # 只打印全部候选量测，不改 picks
"""
from __future__ import annotations

import json
import os
import sys

import numpy as np
from PIL import Image

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_FP_DIR = os.path.join(PROJECT_ROOT, "assets", "raw_fp")
PICKS_FILE = os.path.join(PROJECT_ROOT, "tools", ".fp_picks.json")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import process_assets as pa  # noqa: E402  同目录复用抠图管线

CAR_COLORS = ["red", "blue", "yellow", "green", "purple", "orange"]

# 惩罚权重: 前轮探头是本次要根修的问题，权重最高
PEEK_WEIGHT = 800
ASYM_WEIGHT = 200
# 抠图后质检阈值(与 qa_assets 对齐): 青残留/覆盖率
KEYED_CYAN_MAX = 0.005
KEYED_COVER_MIN = 0.30


def front_peek_frac(img: Image.Image) -> float:
    """前轮探头量测: 上侧带左右侧条内暗色(轮胎黑)占比，越高越俯视。"""
    arr = np.asarray(img.convert("RGBA")).astype(np.float32)
    alpha = arr[:, :, 3]
    ys, xs = np.nonzero(alpha > 30)
    if len(ys) < 100:
        return 0.0
    y0, y1, x0, x1 = int(ys.min()), int(ys.max()), int(xs.min()), int(xs.max())
    h, w = y1 - y0 + 1, x1 - x0 + 1
    # 上侧带: y 12%-48%(轮翼下方、后轮顶上方的区域)；侧条: x 各 24%
    band = arr[y0 + int(0.12 * h):y0 + int(0.48 * h), :, :]
    dark = (band[:, :, :3].max(axis=2) < 60) & (band[:, :, 3] > 60)
    left = dark[:, :int(0.24 * w)]
    right = dark[:, int(0.76 * w):]
    area = left.size + right.size
    if area == 0:
        return 0.0
    return float((left.sum() + right.sum()) / area)


def asym_frac(img: Image.Image) -> float:
    """左右不对称量测: alpha 左右半逐行宽差总和/总面积，3/4 视角车斜置时高。"""
    arr = np.asarray(img.convert("RGBA")).astype(np.float32)
    alpha = arr[:, :, 3] > 30
    ys, xs = np.nonzero(alpha)
    if len(ys) < 100:
        return 0.0
    y0, y1, x0, x1 = int(ys.min()), int(ys.max()), int(xs.min()), int(xs.max())
    sub = alpha[y0:y1 + 1, x0:x1 + 1]
    w = sub.shape[1]
    half = w // 2
    lw = sub[:, :half].sum(axis=1).astype(np.float64)
    rw = sub[:, w - half:].sum(axis=1).astype(np.float64)
    total = max(1.0, float(sub.sum()))
    return float(np.abs(lw - rw).sum() / total)


def measure_candidate(path: str) -> dict:
    """单候选量测: 在抠图后成品的车体 bbox 上量测探头/不对称 + 青残留/覆盖率。

    注意: 必须在抠图后量测——原图是无透明通道的青底满幅图(bbox=全图)，
    侧条被青色背景稀释、asym 恒 0(alpha 全 255)；抠图后 bbox=车体，
    前轮探头/3/4 斜置才可判别。
    """
    img = Image.open(path)
    peek, asym, keyed_cyan, cover = 1.0, 1.0, 0.0, 0.0
    try:
        out = pa._extract_scenery(img, 512)
        if out is not None:
            peek = front_peek_frac(out)
            asym = asym_frac(out)
            oarr = np.asarray(out).astype(np.float32)
            r, g, b, a = oarr[:, :, 0], oarr[:, :, 1], oarr[:, :, 2], oarr[:, :, 3]
            fg = a > 60
            if fg.sum() > 0:
                # 青残留用合成视角判据(与 qa_assets._check_fp 对齐)
                cyan = ((g > 40) & (b > 40) & (np.abs(g - b) < 30) &
                        (r < g - 25) & (r < b - 25) & fg)
                keyed_cyan = float(cyan.sum() / fg.sum())
                cover = float(fg.sum() / fg.size)
    except Exception:
        # 有意 fail-open: 单候选抠图失败按极差处理，不拖垮整体重挑
        peek, asym, keyed_cyan, cover = 1.0, 1.0, 1.0, 0.0
    score = peek * PEEK_WEIGHT + asym * ASYM_WEIGHT
    if keyed_cyan > KEYED_CYAN_MAX:
        score += 500
    if cover < KEYED_COVER_MIN:
        score += 200
    if cover <= 0.0:
        score += 1000  # 抠空垫底
    return {"path": path, "peek": round(peek, 4), "asym": round(asym, 4),
            "cyan": round(keyed_cyan, 4), "cover": round(cover, 3),
            "score": round(score, 1)}


def main() -> None:
    report_only = "--report" in sys.argv
    picks = {}
    if os.path.exists(PICKS_FILE):
        with open(PICKS_FILE, "r", encoding="utf-8") as f:
            picks = json.load(f)
    for color in CAR_COLORS:
        files = sorted(fn for f in os.listdir(RAW_FP_DIR)
                       if (fn := f).startswith(f"car_rear_{color}_"))
        if not files:
            print(f"[车尾] {color}: 无候选，跳过")
            continue
        rows = [measure_candidate(os.path.join(RAW_FP_DIR, fn)) for fn in files]
        rows.sort(key=lambda r: r["score"])
        best = rows[0]
        print(f"[车尾] {color}: " + " | ".join(
            f"#{i}(peek={r['peek']},asym={r['asym']},cyan={r['cyan']},s={r['score']})"
            for i, r in enumerate(rows)))
        if not report_only:
            picks[f"car_rear_{color}"] = [best["path"]]
    if not report_only:
        with open(PICKS_FILE, "w", encoding="utf-8") as f:
            json.dump(picks, f, ensure_ascii=False, indent=2)
        print("picks 已更新 →", PICKS_FILE)


if __name__ == "__main__":
    main()
