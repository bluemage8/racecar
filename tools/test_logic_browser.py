# -*- coding: utf-8 -*-
"""test_logic_browser.py - 无 node 环境下用无头浏览器跑 game.js 逻辑测试.

原理：tools/test_game_logic.js 是唯一事实源。本脚本读取它，剥掉 node 专属
部分（require / process.exit），包进 IIFE 注入加载了 index.html 的无头
Chromium 执行——game.js 以 <script> 加载后类都在全局词法作用域，可直接引用；
index.html 提供完整 DOM 骨架，game.js 的 init() 正常初始化。

运行：python tools/test_logic_browser.py
退出码：0 = 全部通过；1 = 有失败或 harness 构建失败。
"""
import os
import subprocess
import sys
import time

sys.stdout.reconfigure(encoding='utf-8', errors='replace')

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEST_SRC = os.path.join(ROOT, 'tools', 'test_game_logic.js')
PORT = 8770
BASE = f'http://localhost:{PORT}'


def build_test_script() -> str:
    """读 test_game_logic.js，剥 node 依赖，包 IIFE，返回可注入的脚本文本。"""
    with open(TEST_SRC, 'r', encoding='utf-8') as f:
        src = f.read()
    # 剥 node 专属行（精确匹配，文件结构变化时 fail loudly）
    for needle, repl in (
        ("const path = require('path');", ''),
        ("const G = require(path.join(__dirname, '..', 'web', 'game.js'));",
         'const G = window.__G;'),
        ('process.exit(fail ? 1 : 0);', 'return { pass, fail, log };'),
    ):
        if needle not in src:
            raise RuntimeError(f'test_game_logic.js 结构变化，找不到：{needle}')
        src = src.replace(needle, repl)
    return f"""window.__G = {{ SegmentTrack, PlayerCar, AICar, Race, placeScenery, computeAI,
  driveLaneCar, ROAD_RECIPE, TRACKS, CAR_DEFS, TOTAL_LAPS, SEG_LEN, ROAD_WIDTH, MAX_SPEED,
  ACCEL, BRAKE, CAMERA_HEIGHT, CAMERA_DEPTH, PLAYER_Z, CENTRIFUGAL, STEER_RATE,
  DRAW_DIST, mulberry32, clamp, lerp, fmtTime, fogF }};
window.__result = (function() {{
  const log = [];
  const _log = console.log, _err = console.error;
  console.log = m => log.push(String(m));
  console.error = m => log.push(String(m));
{src}
  console.log = _log; console.error = _err;
}})();"""


def main() -> int:
    from playwright.sync_api import sync_playwright

    script = build_test_script()
    # 静态站：python -m http.server 直接伺服仓库根（index.html 在根）
    server = subprocess.Popen(
        [sys.executable, '-m', 'http.server', str(PORT), '--bind', '127.0.0.1'],
        cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(1.5)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page()
            pageerrors = []
            page.on('pageerror', lambda e: pageerrors.append(str(e)))
            page.goto(BASE, wait_until='load')
            page.wait_for_selector('#btn-start', state='visible', timeout=15000)
            page.add_script_tag(content=script)
            result = page.evaluate('() => window.__result')
            browser.close()
    finally:
        server.terminate()

    if pageerrors:
        print('页面错误（语法/引用）：')
        for e in pageerrors[:10]:
            print(' ', e[:300])
        return 1
    if not result:
        print('未取到测试结果（__result 为空）')
        return 1

    log = result.get('log', [])
    # 测试体自身的汇总行已在 log 里，去重后打印
    if log and log[-1].strip().startswith('===='):
        log = log[:-1]
    for line in log:
        print(line)
    print(f"\n==== {result['pass']} 通过 / {result['fail']} 失败 ====")
    # GBK 控制台会吃掉 ✓/✗，同时写 UTF-8 日志便于定位失败项
    with open(os.path.join(ROOT, 'tools', '.test_last.log'), 'w', encoding='utf-8') as f:
        for line in log:
            f.write(line + '\n')
        f.write(f"==== {result['pass']} 通过 / {result['fail']} 失败 ====\n")
    return 1 if result['fail'] else 0


if __name__ == '__main__':
    sys.exit(main())
