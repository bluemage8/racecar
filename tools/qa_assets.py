"""qa_assets.py - 赛车游戏素材程序化质量检查.

职责：不依赖人眼，对已处理素材做可量化的质量检查并打印报告：
- 车图：车头朝向（端宽几何判据：车鼻窄楔形在顶、尾翼宽横条在底）、
  抠图残留（前景内青色系像素占比）、半透明边缘占比、不透明覆盖率
- 纹理：四边接缝色差比值（无缝化后应≈1）、整体方差（不能是纯色）
- 标题图：尺寸与模式
- 装饰精灵：尺寸上限、前景覆盖率、青色残留、manifest.json 与文件对齐

用法：
- python qa_assets.py          检查全部素材，异常项exit 1
"""

from __future__ import annotations

import json
import os
import sys

import numpy as np
from PIL import Image

# ─────────────────────────── 路径与常量 ───────────────────────────

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CARS_DIR = os.path.join(PROJECT_ROOT, "assets", "cars")
ASSETS_DIR = os.path.join(PROJECT_ROOT, "assets")
SCENERY_DIR = os.path.join(PROJECT_ROOT, "assets", "scenery")
FP_DIR = os.path.join(PROJECT_ROOT, "assets", "fp")

CAR_KEYS = ["car_red", "car_blue", "car_yellow", "car_green", "car_purple", "car_orange"]
TEXTURE_KEYS = ["grass", "asphalt"]
SCENERY_TYPES = ["tree", "bush", "rock"]

# 阈值注册表：超阈值即判异常（判据经 tools/diag_orient.py 逐行宽度曲线验证）
T_CYAN_FRAC = 0.005      # 前景青色残留占比上限（去色后应≈0）
T_HALO_FRAC = 0.35       # 半透明像素占不透明包围盒比例上限（羽化边缘正常 <0.1）
T_SEAM_RATIO = 1.6       # 纹理对边差 / 图内相邻差 的比值上限（≈1 为无缝）
T_END_WIDTH_MARGIN = 0.08  # 车头朝向：顶端3%行宽应比底端窄至少此值（车鼻窄、尾翼宽）
T_SCENERY_MAX = 256      # 装饰精灵长边上限（与 process_assets.py SCENERY_OUT 对齐）
T_SCENERY_COVER = 0.30   # 装饰前景覆盖率下限（过低=抠图残缺）
T_FP_REAR_MAX = 512      # 车尾 billboard 长边上限（与 process_assets.py FP_REAR_OUT 对齐）


def _load_rgba(path: str) -> np.ndarray:
    """读图为 float32 RGBA 数组；失败抛异常（QA 场景应直接暴露错误）。"""
    img = Image.open(path).convert("RGBA")
    return np.asarray(img).astype(np.float32)


def _check_car(key: str) -> list[str]:
    """检查单车素材；返回异常描述列表（空 = 通过）。"""
    problems: list[str] = []
    arr = _load_rgba(os.path.join(CARS_DIR, f"{key}.png"))
    h, w, _ = arr.shape
    alpha = arr[:, :, 3]
    opaque = alpha > 200

    # 不透明像素的包围盒（处理管线已居中，包围盒应接近画布中心）
    ys, xs = np.where(opaque)
    if len(ys) == 0:
        return [f"{key}: 整图无前景（抠图失败）"]
    y0, y1, xs0, xs1 = ys.min(), ys.max(), xs.min(), xs.max()
    bh, bw = y1 - y0 + 1, xs1 - xs0 + 1
    coverage = opaque.sum() / (bh * bw)
    if coverage < 0.25:
        problems.append(f"{key}: 前景覆盖率 {coverage:.2f} 过低（疑似抠图残缺）")

    # 车头朝向几何判据（经逐行宽度曲线验证）：车鼻=渐窄楔形，尾翼=等宽横条
    # → 顶端 3% 行的平均宽度应显著小于底端 3%（处理目标：车头朝上）
    row_w = (opaque.sum(axis=1) / (xs1 - xs0 + 1))[y0:y1 + 1]
    n_end = max(2, int(bh * 0.03))
    top_w = float(row_w[:n_end].mean())
    bot_w = float(row_w[-n_end:].mean())
    if not top_w < bot_w - T_END_WIDTH_MARGIN:
        problems.append(
            f"{key}: 车头朝向异常（顶端3%宽 {top_w:.2f} vs 底端3%宽 {bot_w:.2f}，"
            f"应顶端窄于底端至少 {T_END_WIDTH_MARGIN}，检查 .car_rotate.json")

    # 前景青色残留（G≈B 均 > R，青色特征）—— 去色步骤后应接近 0。
    # 相对判据：绝对阈值 g>120 会把蓝车合法浅蓝高光 (90,126,255) 误判为残留
    # （|G-B|=129 是高光不是青）；青残留中位 rgb(8,80,95)（车尾图底边实测）。
    r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
    cyanish = ((alpha > 200) & (g > 40) & (b > 40) & (np.abs(g - b) < 30)
               & (r < g - 25) & (r < b - 25))
    cyan_frac = float(cyanish.sum() / opaque.sum())
    if cyan_frac > T_CYAN_FRAC:
        problems.append(f"{key}: 前景青色残留占比 {cyan_frac:.4f} 超阈值 {T_CYAN_FRAC}")

    # 半透明边缘占比（羽化正常；过大说明 alpha 分级失败）
    semi = ((alpha > 10) & (alpha < 200)).sum() / (bh * bw)
    if semi > T_HALO_FRAC:
        problems.append(f"{key}: 半透明像素占比 {semi:.2f} 过高（alpha 分级异常）")

    print(f"[car] {key}: 端宽 上{top_w:.2f}/下{bot_w:.2f}  青残留 {cyan_frac:.4f}  "
          f"半透明 {semi:.3f}  覆盖 {coverage:.2f}  bbox {bw}x{bh}")
    return problems


def _check_texture(key: str) -> list[str]:
    """检查无缝纹理；返回异常描述列表（文件缺失 = 跳过）。"""
    problems: list[str] = []
    path = os.path.join(ASSETS_DIR, f"{key}.png")
    if not os.path.exists(path):
        print(f"[tex] {key}.png 不存在（已退役，跳过）")
        return problems
    arr = _load_rgba(path)[:, :, :3]
    h, w, _ = arr.shape
    # 接缝判据用比值：对边差 ÷ 图内相邻行/列差 ≈ 1 表示平铺连续性与纹理自身一致
    seam_v = float(np.abs(arr[0, :, :] - arr[-1, :, :]).mean())  # 上下边
    seam_h = float(np.abs(arr[:, 0, :] - arr[:, -1, :]).mean())  # 左右边
    intra_v = float(np.abs(np.diff(arr, axis=0)).mean())
    intra_h = float(np.abs(np.diff(arr, axis=1)).mean())
    if max(seam_v / intra_v, seam_h / intra_h) > T_SEAM_RATIO:
        problems.append(
            f"{key}: 接缝比值过大（上下 {seam_v / intra_v:.2f} / 左右 {seam_h / intra_h:.2f} > {T_SEAM_RATIO}）")
    # 整体方差：纯色纹理会让赛道不可读
    std = float(arr.std())
    if std < 8.0:
        problems.append(f"{key}: 纹理方差 {std:.1f} 过低（疑似纯色）")
    print(f"[tex] {key}: 接缝比值 上下 {seam_v / intra_v:.2f} 左右 {seam_h / intra_h:.2f}  方差 {std:.1f}")
    return problems


def _check_scenery() -> list[str]:
    """检查装饰精灵与 manifest；返回异常描述列表（目录缺失 = 跳过不算失败）。"""
    problems: list[str] = []
    if not os.path.isdir(SCENERY_DIR):
        print("[scenery] 目录不存在（尚未生成，跳过）")
        return problems
    files = sorted(f for f in os.listdir(SCENERY_DIR) if f.endswith(".png"))
    per_type: dict[str, int] = {t: 0 for t in SCENERY_TYPES}
    for fname in files:
        arr = _load_rgba(os.path.join(SCENERY_DIR, fname))
        h, w, _ = arr.shape
        alpha = arr[:, :, 3]
        opaque = alpha > 200
        if max(h, w) > T_SCENERY_MAX:
            problems.append(f"{fname}: 长边 {max(h, w)} > {T_SCENERY_MAX}（体积超标）")
        ys, xs = np.where(opaque)
        if len(ys) == 0:
            problems.append(f"{fname}: 整图无前景（抠图失败）")
            continue
        bh, bw = ys.max() - ys.min() + 1, xs.max() - xs.min() + 1
        coverage = float(opaque.sum() / (bh * bw))
        if coverage < T_SCENERY_COVER:
            problems.append(f"{fname}: 前景覆盖率 {coverage:.2f} 过低（疑似抠图残缺）")
        r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
        cyanish = ((alpha > 200) & (g > 40) & (b > 40) & (np.abs(g - b) < 30)
                   & (r < g - 25) & (r < b - 25))
        cyan_frac = float(cyanish.sum() / opaque.sum())
        if cyan_frac > T_CYAN_FRAC:
            problems.append(f"{fname}: 前景青色残留占比 {cyan_frac:.4f} 超阈值 {T_CYAN_FRAC}")
        semi = float(((alpha > 10) & (alpha < 200)).sum() / (bh * bw))
        if semi > T_HALO_FRAC:
            problems.append(f"{fname}: 半透明像素占比 {semi:.2f} 过高（alpha 分级异常）")
        for t in SCENERY_TYPES:
            if fname.startswith(t + "_"):
                per_type[t] += 1
        print(f"[scenery] {fname}: {w}x{h}  覆盖 {coverage:.2f}  青残留 {cyan_frac:.4f}  半透明 {semi:.3f}")
    # manifest 对齐检查：文件存在、类型齐全、引用的文件都在
    mpath = os.path.join(SCENERY_DIR, "manifest.json")
    try:
        with open(mpath, "r", encoding="utf-8") as f:
            manifest = json.load(f)
        refs = [it["file"] for it in manifest.get("files", [])]
    except Exception:
        problems.append(f"manifest.json 缺失或损坏（游戏会退回程序化装饰）")
        refs = []
    for ref in refs:
        if ref not in files:
            problems.append(f"manifest 引用 {ref} 但文件不存在")
    for t in SCENERY_TYPES:
        if per_type[t] == 0:
            problems.append(f"装饰类型 {t} 一张都没有（游戏会退回程序化兜底）")
    if refs:
        print(f"[scenery] manifest {len(refs)} 条，三类齐备：{per_type}")
    return problems


def _check_fp() -> list[str]:
    """检查第一视角素材（车尾 billboard + 侧视装饰 + manifest）。

    目录缺失 = 跳过不算失败（gen_fp_assets.py 未跑时游戏走程序化兜底）。
    """
    problems: list[str] = []
    if not os.path.isdir(FP_DIR):
        print("[fp] 目录不存在（尚未生成，跳过）")
        return problems
    # manifest 先读：引用的 key/file 是检查基准
    mpath = os.path.join(FP_DIR, "manifest.json")
    try:
        with open(mpath, "r", encoding="utf-8") as f:
            manifest = json.load(f)
        car_refs = manifest.get("cars", [])
        sce_refs = manifest.get("scenery", [])
    except Exception:
        problems.append("[fp] manifest.json 缺失或损坏（游戏会退回程序化素材）")
        return problems

    # 车尾图：尺寸上限、覆盖率、青残留、半透明
    for it in car_refs:
        fpath = os.path.join(FP_DIR, "cars_rear", it["file"])
        if not os.path.exists(fpath):
            problems.append(f"[fp] manifest 引用 {it['file']} 但文件不存在")
            continue
        arr = _load_rgba(fpath)
        h, w, _ = arr.shape
        alpha = arr[:, :, 3]
        opaque = alpha > 200
        if max(h, w) > T_FP_REAR_MAX:
            problems.append(f"[fp] {it['file']}: 长边 {max(h, w)} > {T_FP_REAR_MAX}")
        ys, xs = np.where(opaque)
        if len(ys) == 0:
            problems.append(f"[fp] {it['file']}: 整图无前景（抠图失败）")
            continue
        bh, bw = ys.max() - ys.min() + 1, xs.max() - xs.min() + 1
        coverage = float(opaque.sum() / (bh * bw))
        if coverage < T_SCENERY_COVER:
            problems.append(f"[fp] {it['file']}: 前景覆盖率 {coverage:.2f} 过低")
        r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
        cyanish = ((alpha > 200) & (g > 40) & (b > 40) & (np.abs(g - b) < 30)
                   & (r < g - 25) & (r < b - 25))
        cyan_frac = float(cyanish.sum() / opaque.sum())
        if cyan_frac > T_CYAN_FRAC:
            problems.append(f"[fp] {it['file']}: 青色残留占比 {cyan_frac:.4f} 超阈值 {T_CYAN_FRAC}")
        semi = float(((alpha > 10) & (alpha < 200)).sum() / (bh * bw))
        if semi > T_HALO_FRAC:
            problems.append(f"[fp] {it['file']}: 半透明像素占比 {semi:.2f} 过高")

        # 底部烘焙光斑：中性灰亮像素（R≈G≈B，FLUX 地面反光烤进纹理）渲染成
        # 车底"光裙"，与接地阴影叠加后车轮悬空（四轮不着地实测根因）。
        # 中性判据 tol 8：光斑 |r-g|=0-1，车的暗蓝灰内容 |r-b|≥12（30,44,48 级），
        # tol 20 会把后者误判为光斑
        ys_op = np.where(opaque)[0]
        top_op, bot_op = int(ys_op.min()), int(ys_op.max())
        zone = max(2, int((bot_op - top_op) * 0.14))
        blob_rows = 0
        for yy in range(max(0, bot_op - zone), bot_op + 1):
            rowm = alpha[yy] > 40
            if not rowm.any():
                continue
            rr, gg, bb = arr[yy, :, 0], arr[yy, :, 1], arr[yy, :, 2]
            neutral = ((np.abs(rr - gg) < 8) & (np.abs(gg - bb) < 8)
                       & (np.abs(rr - bb) < 8) & ((rr + gg + bb) / 3 > 40)) & rowm
            if float(neutral.sum()) / float(rowm.sum()) > 0.4:
                blob_rows += 1
        if blob_rows > 2:
            problems.append(f"[fp] {it['file']}: 底部光斑残留 {blob_rows} 行（中性灰亮像素→车轮悬空）")

        # 内容贴底：绘制端把图底对齐路面（sy），底边距过大会整车悬空
        op40 = alpha > 40
        ys40 = np.where(op40)[0]
        if len(ys40):
            bottom_margin = (h - 1) - int(ys40.max())
            if bottom_margin > 4:
                problems.append(
                    f"[fp] {it['file']}: 内容底边距 {bottom_margin}px > 4（图底对齐路面绘制，会悬空）")
        print(f"[fp-car] {it['file']}: {w}x{h}  覆盖 {coverage:.2f}  青残留 {cyan_frac:.4f}  半透明 {semi:.3f}")

    # 侧视装饰：同 scenery 判据，长边 256
    per_type: dict[str, int] = {t: 0 for t in SCENERY_TYPES}
    for it in sce_refs:
        fpath = os.path.join(FP_DIR, "scenery", it["file"])
        if not os.path.exists(fpath):
            problems.append(f"[fp] manifest 引用 {it['file']} 但文件不存在")
            continue
        arr = _load_rgba(fpath)
        h, w, _ = arr.shape
        alpha = arr[:, :, 3]
        opaque = alpha > 200
        if max(h, w) > T_SCENERY_MAX:
            problems.append(f"[fp] {it['file']}: 长边 {max(h, w)} > {T_SCENERY_MAX}")
        ys, xs = np.where(opaque)
        if len(ys) == 0:
            problems.append(f"[fp] {it['file']}: 整图无前景（抠图失败）")
            continue
        bh, bw = ys.max() - ys.min() + 1, xs.max() - xs.min() + 1
        coverage = float(opaque.sum() / (bh * bw))
        if coverage < T_SCENERY_COVER:
            problems.append(f"[fp] {it['file']}: 前景覆盖率 {coverage:.2f} 过低")
        r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
        cyanish = ((alpha > 200) & (g > 40) & (b > 40) & (np.abs(g - b) < 30)
                   & (r < g - 25) & (r < b - 25))
        cyan_frac = float(cyanish.sum() / opaque.sum())
        if cyan_frac > T_CYAN_FRAC:
            problems.append(f"[fp] {it['file']}: 青色残留占比 {cyan_frac:.4f} 超阈值 {T_CYAN_FRAC}")
        per_type[it["type"]] = per_type.get(it["type"], 0) + 1
        print(f"[fp-sce] {it['file']}: {w}x{h}  覆盖 {coverage:.2f}  青残留 {cyan_frac:.4f}")

    # 六色车尾齐全检查（缺色游戏会用程序化兜底，但应告警）
    rear_keys = {it.get("key") for it in car_refs}
    for k in CAR_KEYS:
        if k not in rear_keys:
            problems.append(f"[fp] 车尾图缺 {k}（游戏将退回程序化车尾）")
    for t in SCENERY_TYPES:
        if per_type.get(t, 0) == 0:
            problems.append(f"[fp] 侧视装饰缺 {t}（游戏将退回程序化兜底）")
    print(f"[fp] manifest：车尾 {len(car_refs)} 张、装饰 {len(sce_refs)} 张（{per_type}）")
    return problems


def main() -> None:
    """入口：跑全部检查，异常时 exit 1。

    位图素材（俯视车/纹理/装饰）已退役——游戏内全部改用 three.js 程序化
    生成，相关目录缺失时跳过（仅 title.png 仍是必需位图）。
    """
    problems: list[str] = []
    if os.path.isdir(CARS_DIR):
        for key in CAR_KEYS:
            problems += _check_car(key)
    else:
        print("[cars] 目录不存在（已退役，程序化生成，跳过）")
    problems += _check_texture("grass")
    problems += _check_texture("asphalt")
    problems += _check_scenery()
    problems += _check_fp()
    t = Image.open(os.path.join(ASSETS_DIR, "title.png"))
    print(f"[title] 尺寸 {t.size[0]}x{t.size[1]} 模式 {t.mode}")
    if problems:
        print("\n发现问题：")
        for p in problems:
            print(f"  - {p}")
        sys.exit(1)
    print("\n全部素材 QA 通过")


if __name__ == "__main__":
    main()
