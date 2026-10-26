# 临时调试脚本（隔离本地）: 查游戏屏幕层状态 + 段投影 + 控制台错误。
# 用法: python tools/debug_state.py [等待秒]
import sys

from playwright.sync_api import sync_playwright

WAIT = float(sys.argv[1]) if len(sys.argv) > 1 else 20.0

with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={"width": 1280, "height": 720})
    msgs = []
    pg.on("console", lambda m: msgs.append(m.text))
    pg.on("pageerror", lambda e: msgs.append("PAGEERROR: " + str(e)))
    pg.goto("http://localhost:8765/?auto")
    pg.wait_for_timeout(3000)
    pg.click("#btn-start")
    pg.wait_for_timeout(1200)
    pg.click(".car-card")
    pg.wait_for_timeout(300)
    pg.click("#btn-race")
    pg.wait_for_timeout(int(WAIT * 1000))
    dbg = pg.evaluate("window.__race_debug && window.__race_debug()")
    if dbg:
        print("pos=%s spd=%s base=%s lap=%s x=%s" % (
            dbg.get("pos"), dbg.get("spd"), dbg.get("baseIdx"), dbg.get("lap"), dbg.get("x")))
    st = pg.evaluate("""(() => {
        const g = id => document.getElementById(id);
        const cv = g('game-canvas');
        const cs = cv ? getComputedStyle(cv) : null;
        const ts = getComputedStyle(g('screen-title'));
        return { title: g('screen-title').className, select: g('screen-select').className,
                 results: g('screen-results').className, pause: g('screen-pause').className,
                 hud: g('hud').style.display,
                 cvDisplay: cs ? cs.display : null, cvZ: cs ? cs.zIndex : null,
                 cvPos: cs ? cs.position : null, cvW: cs ? cs.width : null,
                 titleZ: ts.zIndex, titlePos: ts.position, titleBg: ts.background.slice(0, 80) };
    })()""")
    print("screens:", st)
    pg.screenshot(path=r"C:\dsh\racecar\tools\_band_check.png")
    print("console %d 条" % len(msgs))
    for m in msgs[:8]:
        print(" -", m[:200])
    b.close()
