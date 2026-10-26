# -*- coding: utf-8 -*-
"""_probe_crest_full.py - 坡顶帧完整数据采集（段投影 + 全宽像素矩阵）.

- ?auto&debug=1 跑到 base∈[124,132]（坡顶区），截图 _crest5.png
- dump .crest5.json: 48 段全投影 + 像素矩阵（x 0-1280 步 40, y 250-560）
- 目的: 区分坡顶 tan 带/树遮挡/路缺口（fill 记录器已证明道路连续）
"""
import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

BASE = "http://localhost:8765/?auto=1&debug=1"
OUT_JSON = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".crest5.json")
OUT_PNG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_crest5.png")
TARGET_LO, TARGET_HI = 124, 132
MAX_WAIT = 40.0


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 720})
        page.goto(BASE)
        page.wait_for_timeout(3000)
        page.click("#btn-start")
        page.wait_for_timeout(1200)
        page.click(".car-card")
        page.wait_for_timeout(300)
        page.click("#btn-race")

        t0 = time.time()
        captured = None
        while time.time() - t0 < MAX_WAIT:
            st = page.evaluate("window.__race_debug ? window.__race_debug() : null")
            if st is None:
                time.sleep(0.5)
                continue
            base = st.get("baseIdx", -1)
            if TARGET_LO <= base <= TARGET_HI:
                captured = st
                page.screenshot(path=OUT_PNG)
                break
            time.sleep(0.4)

        if captured is None:
            print("[probe] 未捕获到坡顶帧（base 124-132）")
            browser.close()
            return 1

        # 像素矩阵（在浏览器里取，避免再写文件）
        ys = list(range(250, 561, 10))
        xs = list(range(0, 1281, 40))
        pixels = page.evaluate(
            """([ys, xs]) => {
                const c = document.querySelector('canvas');
                const ctx = c.getContext('2d');
                const img = ctx.getImageData(0, 0, c.width, c.height);
                const out = [];
                for (const y of ys) {
                    const row = [];
                    for (const x of xs) {
                        const i = (y * c.width + x) * 4;
                        row.push([img.data[i], img.data[i+1], img.data[i+2]]);
                    }
                    out.push(row);
                }
                return out;
            }""",
            [ys, xs],
        )

        data = {"state": captured, "ys": ys, "xs": xs, "pixels": pixels}
        with open(OUT_JSON, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        print(f"[probe] captured pos={captured.get('pos')} base={captured.get('baseIdx')} "
              f"hor={captured.get('horizonY')} playerY={captured.get('playerY')}")
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
