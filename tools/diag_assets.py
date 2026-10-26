"""diag_assets.py - 素材朝向与接缝精细诊断（一次性调试脚本，不入库）.

职责：qa_assets.py 的启发式报警后，输出更细的证据辅助判断：
- 车图：按高度 10 等分带打印亮度剖面 + 每带不透明像素宽度（归一化）
  车头特征 = 亮且窄（渐窄的车鼻），车尾特征 = 暗且宽（黑色碳纤维尾翼）
- 纹理：对比「对边差」与「图内相邻行/列差」，比值≈1 说明平铺连续性
  与纹理自身一致（即无可见接缝）
"""

from __future__ import annotations

import os

import numpy as np
from PIL import Image

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CARS_DIR = os.path.join(PROJECT_ROOT, "assets", "cars")
RAW_DIR = os.path.join(PROJECT_ROOT, "assets", "raw")
ASSETS_DIR = os.path.join(PROJECT_ROOT, "assets")

CAR_KEYS = ["car_red", "car_blue", "car_yellow", "car_green", "car_purple", "car_orange"]
BANDS = 10


def _profile_car(tag: str, arr: np.ndarray, opaque: np.ndarray) -> None:
    """打印单车 10 带亮度/宽度剖面。"""
    ys, xs = np.where(opaque)
    y0, y1 = ys.min(), ys.max()
    x0, x1 = xs.min(), xs.max()
    lum = arr[:, :, :3].mean(axis=2)
    print(f"  {tag}: bbox 行 {y0}-{y1} 列 {x0}-{x1}")
    parts = []
    for b in range(BANDS):
        ra = y0 + (y1 - y0 + 1) * b // BANDS
        rb = y0 + (y1 - y0 + 1) * (b + 1) // BANDS
        m = opaque[ra:rb, :]
        if m.sum() == 0:
            parts.append(f"b{b}:--")
            continue
        v = float((lum[ra:rb, :] * m).sum() / m.sum())
        wd = float(m.sum() / (rb - ra)) / (x1 - x0 + 1)
        parts.append(f"b{b}:{v:5.0f}/{wd:.2f}")
    print("    " + "  ".join(parts))


def diag_car(key: str) -> None:
    """处理后车图 + 原图前景（按与背景色距离）双剖面。"""
    print(f"[{key}]")
    img = Image.open(os.path.join(CARS_DIR, f"{key}.png")).convert("RGBA")
    arr = np.asarray(img).astype(np.float32)
    _profile_car("处理后", arr, arr[:, :, 3] > 200)
    raw = Image.open(os.path.join(RAW_DIR, f"{key}.png")).convert("RGB")
    rarr = np.asarray(raw).astype(np.float32)
    # 原图前景：与边缘背景色的距离 > 150（避开抠图算法细节，仅取强前景）
    h, w, _ = rarr.shape
    band = max(8, min(h, w) // 20)
    patches = np.concatenate([
        rarr[:band, :band].reshape(-1, 3), rarr[-band:, -band:].reshape(-1, 3),
        rarr[:band, -band:].reshape(-1, 3), rarr[-band:, :band].reshape(-1, 3)])
    key_color = np.median(patches, axis=0)
    dist = np.sqrt(((rarr - key_color) ** 2).sum(axis=2))
    _profile_car("原图", rarr, dist > 150)


def diag_texture(key: str) -> None:
    """对比处理后纹理的对边差与图内相邻差。"""
    arr = np.asarray(Image.open(os.path.join(ASSETS_DIR, f"{key}.png")).convert("RGB")).astype(np.float32)
    h, w, _ = arr.shape
    seam_v = float(np.abs(arr[0, :, :] - arr[-1, :, :]).mean())
    seam_h = float(np.abs(arr[:, 0, :] - arr[:, -1, :]).mean())
    intra_v = float(np.abs(np.diff(arr[:, :, :], axis=0)).mean())
    intra_h = float(np.abs(np.diff(arr[:, :, :], axis=1)).mean())
    print(f"[{key}] 对边差 上/下 {seam_v:5.1f} 左/右 {seam_h:5.1f} | "
          f"图内相邻行 {intra_v:5.1f} 列 {intra_h:5.1f} | "
          f"比值 {seam_v / intra_v:.2f} / {seam_h / intra_h:.2f}（≈1 为无缝）")


def main() -> None:
    for key in CAR_KEYS:
        diag_car(key)
    print()
    for key in ["grass", "asphalt"]:
        diag_texture(key)


if __name__ == "__main__":
    main()
