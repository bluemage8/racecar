# -*- coding: utf-8 -*-
"""debug_catch.py - ?auto 试跑中轮询 __race_debug，抓投影爆炸瞬间（仅本地调试用）.

判定：某段 p1.scale>0.0015 且 p2.y<p1.y 且 p2.y<720（即将全屏渲染的近段）
或 p1.screen.y < -2000（投影飞出屏顶）。命中时截图 + dump 数据。
"""
from playwright.sync_api import sync_playwright
import time, os, json

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_browser_shots")
os.makedirs(OUT, exist_ok=True)

def anomaly(d):
    hits = []
    for r in d["rows"]:
        n, idx, y1, y2, sc, clip, looped = r
        if sc > 0.0015 and y2 < y1 and y2 < 720 and n >= 1:
            hits.append(("FULLSCREEN", r))
        if y1 < -2000:
            hits.append(("SKYHIGH", r))
    return hits

def main():
    caught = 0
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 720})
        errs = []
        page.on("pageerror", lambda e: errs.append(str(e)))
        page.goto("http://localhost:8765/?auto", wait_until="load")
        time.sleep(3.0)
        page.click("#btn-start")
        time.sleep(1.2)
        page.click(".car-card")
        time.sleep(0.3)
        page.click("#btn-race")

        t0 = time.time()
        while time.time() - t0 < 60 and caught < 4:
            time.sleep(1.0)
            d = page.evaluate("window.__race_debug ? window.__race_debug() : null")
            if not d:
                continue
            hits = anomaly(d)
            if hits:
                caught += 1
                fp = os.path.join(OUT, f"catch{caught}_{time.time()-t0:.0f}s.png")
                page.screenshot(path=fp)
                print(f"\n=== 捕获 #{caught} @ {time.time()-t0:.0f}s  lap={d['lap']} spd={d['spd']} pos={d['pos']} x={d['x']} grass={d['grass']} baseIdx={d['baseIdx']} ===")
                for kind, r in hits[:6]:
                    print(f"  [{kind}] n={r[0]} idx={r[1]} y1={r[2]} y2={r[3]} scale={r[4]} clip={r[5]} looped={r[6]}")
                # 顺带打 n=0..12 的全景
                print("  near:", [tuple(r) for r in d["rows"][:13]])
        browser.close()
    print(f"\npageerrors: {len(errs)}")
    for e in errs[:5]:
        print(" ", e[:200])

if __name__ == "__main__":
    main()
