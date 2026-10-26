"""diag_orient.py - 车头朝向决定性几何诊断（一次性调试脚本）.

判据（对俯视赛车精灵图成立）：
1. 端部形状：车鼻是渐窄楔形（端部 3% 行平均宽度小），尾翼是等宽横条
   （端部 3% 行平均宽度大）→ 窄端=车头
2. 黑色像素质心：黑色碳纤维尾翼集中在车尾 → 近黑像素(lum<38)的
   纵向质心应偏向车尾一侧
"""

from __future__ import annotations

import os

import numpy as np
from PIL import Image

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CARS_DIR = os.path.join(PROJECT_ROOT, "assets", "cars")
CAR_KEYS = ["car_red", "car_blue", "car_yellow", "car_green", "car_purple", "car_orange"]
END_FRac_ROWS = 0.03   # 端部取样比例（bbox 高度的 3%）
BLACK_T = 38.0          # 近黑阈值（碳纤维尾翼 lum 明显低于轮胎的 50-70）


def main() -> None:
    for key in CAR_KEYS:
        arr = np.asarray(Image.open(os.path.join(CARS_DIR, f"{key}.png")).convert("RGBA")).astype(np.float32)
        alpha = arr[:, :, 3] > 200
        ys, xs = np.where(alpha)
        y0, y1 = ys.min(), ys.max()
        h_bbox = y1 - y0 + 1
        x0, x1 = xs.min(), xs.max()
        w_bbox = x1 - x0 + 1
        row_w = alpha.sum(axis=1) / w_bbox  # 每行归一化宽度

        # 1) 端部 3% 平均行宽：窄端 = 车鼻
        n_end = max(2, int(h_bbox * END_FRac_ROWS))
        top_w = float(row_w[y0:y0 + n_end].mean())
        bot_w = float(row_w[y1 - n_end + 1:y1 + 1].mean())

        # 2) 近黑像素纵向质心（0=顶 1=底）
        lum = arr[:, :, :3].mean(axis=2)
        black = alpha & (lum < BLACK_T)
        if black.sum() > 50:
            bys, _ = np.where(black)
            centroid = float(((bys - y0) / h_bbox).mean())
            black_info = f"黑色像素 {black.sum():6d} 质心位置 {centroid:.2f}"
        else:
            centroid = float("nan")
            black_info = "黑色像素过少"

        # 判定
        if top_w < bot_w - 0.08:
            verdict = "车头朝上（顶端更窄）"
        elif bot_w < top_w - 0.08:
            verdict = "车头朝下（底端更窄）"
        else:
            verdict = "两端宽度接近，不定"
        # 黑色质心辅助：朝上时尾翼在底部，质心应 > 0.6
        if not np.isnan(centroid):
            if centroid > 0.60:
                verdict += " + 黑色质心偏底部(尾翼在底) → 朝上"
            elif centroid < 0.40:
                verdict += " + 黑色质心偏顶部(尾翼在顶) → 朝下"
        # 逐行宽度曲线：首/尾各 15 行（车鼻=单调渐宽，尾翼端=先宽后窄再宽的震荡）
        head_rows = " ".join(f"{row_w[y]:.2f}" for y in range(y0, min(y0 + 15, y1 + 1)))
        tail_rows = " ".join(f"{row_w[y]:.2f}" for y in range(max(y0, y1 - 14), y1 + 1))
        print(f"[{key}] 顶端3%宽 {top_w:.2f} / 底端3%宽 {bot_w:.2f} | {black_info} | {verdict}")
        print(f"    首15行宽: {head_rows}")
        print(f"    尾15行宽: {tail_rows}")


if __name__ == "__main__":
    main()
