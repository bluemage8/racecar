# 临时调试脚本（隔离本地）: 抓横带出现时刻的 __race_debug 段投影。
# 用法: python tools/debug_band.py [起始秒] [帧数]
# 输出: 每帧截图 + 近场 48 段 [n, idx, y1, y2, scale, clip, looped]
import sys
import time

from playwright.sync_api import sync_playwright

T0 = float(sys.argv[1]) if len(sys.argv) > 1 else 20.0
FRAMES = int(sys.argv[2]) if len(sys.argv) > 2 else 5

with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={"width": 1280, "height": 720})
    pg.goto("http://localhost:8765/?auto")
    pg.wait_for_timeout(3000)
    pg.click("#btn-start")
    pg.wait_for_timeout(1200)
    pg.click(".car-card")
    pg.wait_for_timeout(300)
    pg.click("#btn-race")
    pg.wait_for_timeout(int(max(0, T0 - 1.5) * 1000))
    for i in range(FRAMES):
        pg.wait_for_timeout(1000)
        dbg = pg.evaluate("window.__race_debug && window.__race_debug()")
        pg.screenshot(path=r"C:\dsh\racecar\tools\_band_%02d.png" % (T0 + i))
        if dbg:
            print("=== t=%ds pos=%s spd=%s base=%s x=%s" % (
                T0 + i, dbg.get("pos"), dbg.get("spd"), dbg.get("baseIdx"), dbg.get("x")))
            for r in dbg.get("rows", []):
                print(r)
        time.sleep(0.1)
    b.close()
