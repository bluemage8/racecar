# -*- coding: utf-8 -*-
"""clean_rear_blob.py - 清除车尾贴图底部烘焙的浅灰光斑 + 重新按 bbox 裁剪.

问题：FLUX 生成车尾图时把地面反光/软阴影烤进纹理底部（中性灰 R≈G≈B、
alpha 221-250、向下变亮），渲染成车底"光裙"，与接地阴影叠加后车轮
看起来悬空（四轮不着地）。

处理：
1. 从底向上找连续"光斑行"（中性灰亮像素占该行不透明像素 >50%）
2. 光斑区内中性灰亮像素 alpha 置 0（暗色轮胎/车身内容不受影响）
3. 重新按不透明 bbox 裁剪（+2px 边距）——绘制端把图底对齐路面，
   内容必须贴底，否则清理后轮胎又会悬空
4. 覆盖前备份原图到 _rear_blob_backup/
"""
import os
import sys

from PIL import Image

sys.stdout.reconfigure(encoding='utf-8', errors='replace')

FP = r'C:\workspace\racecar\assets\fp\cars_rear'
BACKUP = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_rear_blob_backup')

NEUTRAL_TOL = 10     # R/G/B 两两差值上限（中性灰判据；光斑 |r-g|=0-1，
                     # 车的暗蓝灰内容 |r-b|≥12，tol 20 会误伤车内容）
BRIGHT_MIN = 40      # 亮度下限（光斑中位调 49-51；保护暗色轮胎/车身）
BLOB_ROW_FRAC = 0.4  # 中性灰像素占该行不透明像素比例（与 qa_assets.py 对齐）


def is_blob_px(px_):
    r, g, b, a = px_
    return (a > 5 and abs(r - g) < NEUTRAL_TOL and abs(g - b) < NEUTRAL_TOL
            and abs(r - b) < NEUTRAL_TOL and (r + g + b) / 3 > BRIGHT_MIN)


def clean(path: str) -> None:
    name = os.path.basename(path)
    bpath = os.path.join(BACKUP, name)
    if os.path.exists(bpath):
        img = Image.open(bpath).convert('RGBA')   # 从备份恢复原图（可重复运行）
    else:
        img = Image.open(path).convert('RGBA')
    w, h = img.size
    p = img.load()

    rows = [y for y in range(h) if any(p[x, y][3] > 40 for x in range(0, w, 4))]
    y0, y1 = rows[0], rows[-1]

    # 底部区域（bbox 底部 16%）：所有"中性灰亮占优"的行都算光斑区，
    # 行内光斑像素全部清除。不依赖从底向上的连续性——部分清理过的图上
    # 连续性判断会提前断掉（实测 run2 只清到 1 行）。
    zone = max(2, int((y1 - y0) * 0.16))
    blob_rows = 0
    cleaned = 0
    for y in range(max(0, y1 - zone), h):
        pts = [x for x in range(w) if p[x, y][3] > 40]
        if not pts:
            continue
        frac = sum(1 for x in pts if is_blob_px(p[x, y])) / len(pts)
        if frac > 0.25:
            blob_rows += 1
            for x in pts:
                if is_blob_px(p[x, y]):
                    p[x, y] = (0, 0, 0, 0)
                    cleaned += 1

    # 重新按 bbox 裁剪（alpha>40 口径，+2px 边距）——绘制端把图底对齐路面，
    # 内容必须贴底。alpha<40 的光斑软边残留（2-14% 不透明度，视觉不可见）
    # 不能撑住 bbox，否则轮胎底又会悬空
    TRIM_ALPHA = 40
    rows2 = [y for y in range(h) if any(p[x, y][3] > TRIM_ALPHA for x in range(0, w, 4))]
    cols2 = [x for x in range(w) if any(p[x, y][3] > TRIM_ALPHA for y in range(0, h, 4))]
    ny0, ny1 = max(0, rows2[0] - 2), min(h - 1, rows2[-1] + 2)
    nx0, nx1 = max(0, cols2[0] - 2), min(w - 1, cols2[-1] + 2)
    out = img.crop((nx0, ny0, nx1 + 1, ny1 + 1))

    os.makedirs(BACKUP, exist_ok=True)
    if not os.path.exists(bpath):
        img.save(bpath)                            # 首次运行备份原图
    out.save(path)                                 # 覆盖成品
    print(f'{name}: 光斑区 {blob_rows} 行（bbox 底部 16%），清 {cleaned} px，'
          f'裁剪 {w}x{h} → {out.size[0]}x{out.size[1]}')


for f in sorted(f for f in os.listdir(FP) if f.endswith('.png')):
    clean(os.path.join(FP, f))
print('done')
