# -*- coding: utf-8 -*-
"""debug_crop_mm.py - 从试跑全屏截图裁小地图区域拼对照表（仅本地调试用）."""
import os, glob
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_browser_shots")
shots = sorted(glob.glob(os.path.join(OUT, "d*.png")))
crops = []
for fp in shots:
    img = Image.open(fp)
    # 小地图 HUD 框在右上角（1280x720 视口）
    crops.append((os.path.basename(fp), img.crop((1040, 0, 1280, 170))))

cols = 3
rows = (len(crops) + cols - 1) // cols
sheet = Image.new("RGB", (cols * 244, rows * 192), (24, 26, 32))
dr = ImageDraw.Draw(sheet)
for idx, (name, c) in enumerate(crops):
    cx, cy = (idx % cols) * 244 + 2, (idx // cols) * 192 + 18
    sheet.paste(c, (cx, cy))
    dr.text((cx + 2, cy - 15), name.replace(".png", ""), fill=(255, 180, 80))
sheet.save(os.path.join(OUT, "mm_sheet.png"))
print("saved:", os.path.join(OUT, "mm_sheet.png"), f"{len(crops)} crops")
