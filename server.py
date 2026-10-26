"""server.py - 极速狂飙 web 赛车游戏服务器.

职责：零依赖（仅标准库）静态文件服务器 + 排行榜 API。

用法：
- python server.py            默认端口 8765
- python server.py --port 9000  指定端口

协议说明：
- GET /                    → web/index.html
- GET /game.js /style.css /assets/... → 静态文件
- GET  /api/leaderboard    → {"ok": true, "list": [前 10 名]}（按 totalTime 升序）
- POST /api/leaderboard    → body {"name","car","totalTime","bestLap"}，返回 {"ok": true}
- 排行榜持久化到 leaderboard.json（UTF-8），读不到按空榜单处理
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ─────────────────────────── 路径与常量 ───────────────────────────

PROJECT_ROOT = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(PROJECT_ROOT, "web")
ASSETS_DIR = os.path.join(PROJECT_ROOT, "assets")
LEADERBOARD_FILE = os.path.join(PROJECT_ROOT, "leaderboard.json")  # 排行榜唯一事实来源
MAX_LB_ENTRIES = 10      # 排行榜只保留前 10 名
MAX_NAME_LEN = 20        # 车手名长度上限
DEFAULT_TRACK = "sprint_circuit"   # 缺 track 字段的旧条目归属（第一条赛道）

# 扩展名 → Content-Type 注册表（新增类型先查/扩此表）
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".json": "application/json; charset=utf-8",
    ".ico": "image/x-icon",
}

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(name)s] %(message)s")
log = logging.getLogger("server")

# ─────────────────────────── 排行榜读写 ───────────────────────────


def _load_leaderboard() -> list[dict]:
    """读排行榜；文件不存在或损坏按空榜单处理（有意 fail-open：读失败不能拖垮页面）。"""
    try:
        with open(LEADERBOARD_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_leaderboard(entries: list[dict]) -> None:
    with open(LEADERBOARD_FILE, "w", encoding="utf-8") as f:
        json.dump(entries, f, ensure_ascii=False, indent=2)


def _sorted_top(entries: list[dict]) -> list[dict]:
    """按总时间升序取前 10；坏条目（时间非数字）排在最后并被过滤。"""
    valid = [e for e in entries if isinstance(e, dict) and isinstance(e.get("totalTime"), (int, float))]
    return sorted(valid, key=lambda e: e["totalTime"])[:MAX_LB_ENTRIES]

# ─────────────────────────── HTTP 处理器 ───────────────────────────


class GameHandler(BaseHTTPRequestHandler):
    """静态文件 + 排行榜 API 处理器。"""

    # ── 路由 ──

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/api/leaderboard":
            self._api_lb_get()
            return
        self._serve_static(path)

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/api/leaderboard":
            self._api_lb_post()
            return
        self._send_json(404, {"ok": False, "error": "未知接口"})

    # ── 排行榜 API ──

    def _api_lb_get(self) -> None:
        # ?track= 按赛道过滤；缺 track 字段的旧条目视为第一条赛道
        entries = _load_leaderboard()
        track = self.path.split("?", 1)[1] if "?" in self.path else ""
        params = urllib.parse.parse_qs(track)
        want = (params.get("track") or [None])[0]
        if want:
            entries = [e for e in entries if e.get("track", DEFAULT_TRACK) == want]
        self._send_json(200, {"ok": True, "list": _sorted_top(entries)})

    def _api_lb_post(self) -> None:
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            # 有意 fail-open：请求体解析失败直接拒绝，不影响服务本身
            self._send_json(400, {"ok": False, "error": "请求体不是合法 JSON"})
            return
        name = body.get("name")
        car = body.get("car")
        total_time = body.get("totalTime")
        best_lap = body.get("bestLap")
        track = body.get("track", DEFAULT_TRACK)
        # 字段校验：类型不符一律 400，杜绝脏数据入库
        if not isinstance(name, str) or not name.strip() or len(name) > MAX_NAME_LEN:
            self._send_json(400, {"ok": False, "error": "车手名不合法"})
            return
        if not isinstance(car, str):
            self._send_json(400, {"ok": False, "error": "车辆字段不合法"})
            return
        if not isinstance(total_time, (int, float)) or total_time <= 0:
            self._send_json(400, {"ok": False, "error": "总时间不合法"})
            return
        if not isinstance(best_lap, (int, float)) or best_lap <= 0:
            self._send_json(400, {"ok": False, "error": "最佳圈速不合法"})
            return
        if not isinstance(track, str) or len(track) > MAX_NAME_LEN:
            self._send_json(400, {"ok": False, "error": "赛道字段不合法"})
            return
        entries = _load_leaderboard()
        entries.append({
            "name": name.strip(),
            "car": car,
            "totalTime": round(float(total_time), 2),
            "bestLap": round(float(best_lap), 2),
            "track": track,
            "ts": int(time.time()),
        })
        _save_leaderboard(entries)
        self._send_json(200, {"ok": True})

    # ── 静态文件 ──

    def _serve_static(self, path: str) -> None:
        if path == "/":
            path = "/index.html"
        rel = path.lstrip("/")
        full = os.path.realpath(os.path.join(WEB_DIR if not rel.startswith("assets/") else ASSETS_DIR, rel[len("assets/"):] if rel.startswith("assets/") else rel))
        # 穿越防护：resolve 后必须落在对应目录内，防 ../ 读取任意文件
        base = os.path.realpath(ASSETS_DIR if rel.startswith("assets/") else WEB_DIR)
        if not (full == base or full.startswith(base + os.sep)):
            self._send_json(403, {"ok": False, "error": "禁止访问"})
            return
        if not os.path.isfile(full):
            self._send_json(404, {"ok": False, "error": "文件不存在"})
            return
        ext = os.path.splitext(full)[1].lower()
        ctype = CONTENT_TYPES.get(ext, "application/octet-stream")
        try:
            with open(full, "rb") as f:
                data = f.read()
        except Exception:
            self._send_json(500, {"ok": False, "error": "读取失败"})
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")  # 开发期避免素材缓存旧版
        self.end_headers()
        self.wfile.write(data)

    # ── 工具 ──

    def _send_json(self, code: int, obj: dict) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt: str, *args) -> None:
        """覆盖默认英文日志：中文 + 请求路径。"""
        log.info("%s %s", self.address_string(), fmt % args)

# ─────────────────────────── 入口 ───────────────────────────


def main() -> None:
    """启动服务器：argparse 解析端口，ThreadingHTTPServer 常驻。"""
    parser = argparse.ArgumentParser(description="极速狂飙 web 赛车游戏服务器")
    parser.add_argument("--port", type=int, default=8765, help="监听端口（默认 8765）")
    args = parser.parse_args()
    server = ThreadingHTTPServer(("0.0.0.0", args.port), GameHandler)
    log.info(f"极速狂飙服务器已启动：http://127.0.0.1:{args.port}（Ctrl+C 停止）")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log.info("收到停止信号，服务器退出")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
