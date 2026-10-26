# -*- coding: utf-8 -*-
"""debug_drive.py - ?auto 长距离试跑 + 全程截图/小地图采集（仅本地调试用，不入库）.

跑完 3 圈，每 4s 截一张全屏图 + 抓小地图 canvas（toDataURL 原样 210x150），
收集控制台错误；最后把小地图按时间顺序拼成对照表，定位画面/小地图问题。
"""
from playwright.sync_api import sync_playwright
import time, os, base64, io, sys
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_browser_shots")
os.makedirs(OUT, exist_ok=True)
SHOTS = []
# 试跑时长可从命令行传入（默认 78s 跑完 3 圈）
DURATION = float(sys.argv[1]) if len(sys.argv) > 1 else 78.0

def main():
    console_msgs = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 720})
        page.on("console", lambda m: console_msgs.append((m.type, m.text)))
        page.on("pageerror", lambda e: console_msgs.append(("PAGEERROR", str(e))))

        page.goto("http://localhost:8765/?auto", wait_until="load")
        time.sleep(3.0)
        page.click("#btn-start")
        time.sleep(1.2)
        page.click(".car-card")
        time.sleep(0.3)
        page.click("#btn-race")

        t0 = time.time()
        i = 0
        while time.time() - t0 < DURATION:
            time.sleep(4.0)
            i += 1
            name = f"d{i:02d}_{time.time()-t0:.0f}s.png"
            fp = os.path.join(OUT, name)
            page.screenshot(path=fp)
            mm = page.evaluate("""() => {
                try { return document.querySelector('#minimap').toDataURL('image/png'); }
                catch (e) { return ''; }
            }""")
            hud = page.evaluate("""() => ({
                lap: document.querySelector('#hud-lap').textContent,
                pos: document.querySelector('#hud-pos').textContent,
                time: document.querySelector('#hud-time').textContent,
                total: document.querySelector('#hud-total').textContent,
                spd: document.querySelector('#speed-num').textContent,
            })""")
            SHOTS.append((name, fp, mm, hud))
            print(f"{name}  lap={hud['lap']} pos={hud['pos']} t={hud['time']} spd={hud['spd']}")
        browser.close()

    # 小地图对照表（6 列 × N 行，标注序号）
    if SHOTS:
        cols = 6
        rows = (len(SHOTS) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * 214, rows * 172), (24, 26, 32))
        dr = ImageDraw.Draw(sheet)
        for idx, (name, _, mm, _) in enumerate(SHOTS):
            cx, cy = (idx % cols) * 214 + 2, (idx // cols) * 172 + 2
            if mm:
                # toDataURL 返回带 "data:image/png;base64," 前缀，须剥掉再解码
                img = Image.open(io.BytesIO(base64.b64decode(mm.split(',', 1)[1]))).convert("RGB")
                sheet.paste(img, (cx, cy))
            dr.text((cx + 4, cy + 2), name.replace(".png", ""), fill=(255, 180, 80))
        sheet.save(os.path.join(OUT, "minimap_sheet.png"))

    print("\n===== 控制台消息 =====")
    if not console_msgs:
        print("（无）")
    seen = set()
    for t, txt in console_msgs:
        key = txt[:120]
        if key in seen:
            continue
        seen.add(key)
        print(f"[{t}] {txt[:300]}")
    print(f"(共 {len(console_msgs)} 条)")

if __name__ == "__main__":
    main()
