# -*- coding: utf-8 -*-
"""debug_browser.py - 无头浏览器调试脚本（仅本地调试用，不入库）.

打开 http://localhost:8765，跑完整游戏流程（标题→选车→倒计时→赛车），
各阶段截图 + 收集控制台消息/页面错误，定位画面问题。
"""
from playwright.sync_api import sync_playwright
import time, os, sys

BASE = "http://localhost:8765"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_browser_shots")
os.makedirs(OUT, exist_ok=True)

def main():
    console_msgs = []   # (类型, 文本)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 720})
        page.on("console", lambda m: console_msgs.append((m.type, m.text)))
        page.on("pageerror", lambda e: console_msgs.append(("PAGEERROR", str(e))))

        page.goto(BASE, wait_until="load")
        time.sleep(3.0)  # 等素材加载
        page.screenshot(path=os.path.join(OUT, "s1_title.png"))

        # 标题 → 选车
        page.click("#btn-start")
        time.sleep(1.5)
        page.screenshot(path=os.path.join(OUT, "s2_select.png"))

        # 选第一辆车 → 开赛
        page.click(".car-card")
        time.sleep(0.3)
        page.click("#btn-race")
        time.sleep(1.0)  # 倒计时中
        page.screenshot(path=os.path.join(OUT, "s3_countdown.png"))
        time.sleep(3.5)  # 倒计时结束
        page.screenshot(path=os.path.join(OUT, "s4_race_start.png"))

        # 按住 W 开 4 秒
        page.keyboard.down("w")
        time.sleep(4.0)
        page.screenshot(path=os.path.join(OUT, "s5_race_4s.png"))
        time.sleep(4.0)
        page.keyboard.down("d")
        time.sleep(2.0)
        page.keyboard.up("d")
        page.screenshot(path=os.path.join(OUT, "s6_race_10s.png"))
        page.keyboard.up("w")
        time.sleep(0.5)

        # 读游戏内状态（debug 钩子若存在）
        state = page.evaluate("""() => {
            try {
                if (typeof window.__race_debug === 'function') return window.__race_debug();
                return {hint: 'no __race_debug hook'};
            } catch (e) { return {err: String(e)}; }
        }""")
        print("state:", state)
        browser.close()

    print("\n===== 控制台消息 =====")
    if not console_msgs:
        print("（无）")
    for t, txt in console_msgs:
        print(f"[{t}] {txt[:300]}")

if __name__ == "__main__":
    main()
