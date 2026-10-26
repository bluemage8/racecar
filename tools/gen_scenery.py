"""gen_scenery.py - 通过 8080 FLUX.2 工作台生成赛道装饰素材候选图.

职责：
- 依次为 树/灌木/石头 三类装饰提交 t2i 任务（俯视 + 青底 + 无阴影提示词，
  与既有抠图管线兼容）
- 轮询直到完成，下载全部 9 张候选到 assets/raw_scenery/<key>_<n>.png
- 程序化打分（背景均匀度 + 主体覆盖率贴近期望区间）挑选最佳 3 张，
  写入 tools/.scenery_picks.json 供 process_assets.py 的 scenery 流程使用

用法：
- python gen_scenery.py          全流程（生成 + 下载 + 挑选）
- python gen_scenery.py --pick   跳过生成，只对已下载候选重新打分挑选
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.request

import numpy as np
from PIL import Image

import process_assets as pa   # 同目录：复用抠图核心做挑选前质检（跑本脚本时 sys.path[0]=tools/）

# ─────────────────────────── 路径与常量 ───────────────────────────

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_SCENERY_DIR = os.path.join(PROJECT_ROOT, "assets", "raw_scenery")
PICKS_FILE = os.path.join(PROJECT_ROOT, "tools", ".scenery_picks.json")

BASE_URL = "http://172.16.129.193:8080"

# 装饰任务注册表：key → 提示词（青底 + 俯视 + 无阴影，配合抠图管线）
SCENERY_TASKS = {
    "tree": (
        "Top-down orthographic view of a single large round green leafy tree, "
        "dense full canopy seen from directly above, isolated on a solid flat "
        "uniform cyan background, even studio lighting, absolutely no shadows, "
        "centered composition, video game sprite, photorealistic, ultra detailed, "
        "8k quality"
    ),
    "bush": (
        "Top-down orthographic view of a cluster of small round green bushes "
        "with tiny red and yellow flowers, seen from directly above, isolated on "
        "a solid flat uniform cyan background, even studio lighting, absolutely "
        "no shadows, centered composition, video game sprite, photorealistic, "
        "ultra detailed, 8k quality"
    ),
    "rock": (
        "Top-down orthographic view of a small group of gray granite boulders "
        "with moss patches, seen from directly above, isolated on a solid flat "
        "uniform cyan background, even studio lighting, absolutely no shadows, "
        "centered composition, video game sprite, photorealistic, ultra "
        "detailed, 8k quality"
    ),
}

POLL_INTERVAL_S = 5        # 轮询间隔（工作台 UI 自身 3 秒轮询，5 秒足够礼貌）
JOB_TIMEOUT_S = 900        # 单任务超时（9 张 1024² 实测约 5-7 分钟，留余量）
PICKS_PER_KEY = 3          # 每类挑几张候选进入处理管线
COVERAGE_LO, COVERAGE_HI = 0.12, 0.68  # 主体覆盖率期望区间（太小抠不出/太大溢出画布）
BG_STD_MAX = 30.0          # 背景均匀度：边缘带亮度标准差上限
KEYED_CYAN_MAX = 0.004     # 抠图后青残留占比上限（比 qa_assets 的 0.005 更严，留余量）
KEYED_COVER_MIN = 0.30     # 抠图后前景覆盖率下限（过低=抠图残缺）


def _http_json(url: str, payload: dict | None = None) -> dict:
    """POST(带 body) 或 GET 一个 JSON 接口；网络抖动重试 3 次。"""
    last_err: Exception | None = None
    for _ in range(3):
        try:
            if payload is None:
                with urllib.request.urlopen(url, timeout=15) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            req = urllib.request.Request(
                url, data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=15) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as e:  # 有意宽捕获：轮询循环里网络抖动不应直接终止任务
            last_err = e
            time.sleep(2)
    raise RuntimeError(f"请求失败 {url}: {last_err}")


def _download(url: str, dest: str) -> None:
    """下载二进制到目标路径。"""
    with urllib.request.urlopen(url, timeout=30) as resp:
        data = resp.read()
    with open(dest, "wb") as f:
        f.write(data)


def _abs_url(u: str) -> str:
    """工作台返回的图片 URL 可能是相对路径，统一补全。"""
    return u if u.startswith("http") else BASE_URL + u


def generate_one(key: str, prompt: str) -> list[str]:
    """提交一个 t2i 任务并等待完成，返回下载后的本地文件路径列表。"""
    os.makedirs(RAW_SCENERY_DIR, exist_ok=True)
    print(f"[{key}] 提交生成任务 …", flush=True)
    r = _http_json(f"{BASE_URL}/api/t2i", {"prompt": prompt})
    job_id = r["job_id"]
    print(f"[{key}] job_id={job_id} seed={r.get('seed')}，轮询中 …", flush=True)
    t0 = time.time()
    files: list[str] = []
    while time.time() - t0 < JOB_TIMEOUT_S:
        s = _http_json(f"{BASE_URL}/api/t2i/status/{job_id}")
        status = s.get("status")
        if status == "done" or status == "stopped":
            urls = s.get("images") or []
            print(f"[{key}] {status}，共 {len(urls)} 张，开始下载", flush=True)
            for i, u in enumerate(urls):
                dest = os.path.join(RAW_SCENERY_DIR, f"{key}_{i}.png")
                try:
                    _download(_abs_url(u), dest)
                    files.append(dest)
                except Exception as e:  # 单张下载失败不拖垮整批
                    print(f"[{key}] 第 {i} 张下载失败（跳过）: {e}", flush=True)
            return files
        if status == "failed":
            raise RuntimeError(f"[{key}] 生成失败: {s.get('error')}")
        if int(time.time() - t0) % 30 < POLL_INTERVAL_S:
            print(f"[{key}] … {s.get('done', 0)}/{s.get('total', 9)} "
                  f"已 {int(time.time() - t0)}s", flush=True)
        time.sleep(POLL_INTERVAL_S)
    raise RuntimeError(f"[{key}] 超时（{JOB_TIMEOUT_S}s）")


def score_candidate(path: str) -> float:
    """候选打分，越低越好：背景不均匀 + 覆盖率偏离 + 抠图后青残留/覆盖率惩罚。"""
    arr = np.asarray(Image.open(path).convert("RGB")).astype(np.float32)
    h, w, _ = arr.shape
    band = max(6, min(h, w) // 24)
    # 边缘四角/四边采样背景色（与 process_assets 的抠图采样一致）
    patches = np.concatenate([
        arr[:band, :band].reshape(-1, 3), arr[-band:, -band:].reshape(-1, 3),
        arr[:band, -band:].reshape(-1, 3), arr[-band:, :band:].reshape(-1, 3),
        arr[:band, band:w - band].reshape(-1, 3), arr[-band:, band:w - band].reshape(-1, 3)])
    bg = np.median(patches, axis=0)
    bg_std = float(patches.std(axis=0).mean())
    dist = np.sqrt(((arr - bg) ** 2).sum(axis=2))
    coverage = float((dist > 110).mean())
    # 覆盖率偏离期望区间的距离 + 背景不均匀度（青底不纯=抠图质量差）
    cov_pen = (max(0.0, COVERAGE_LO - coverage) + max(0.0, coverage - COVERAGE_HI)) * 100
    bg_pen = max(0.0, bg_std - BG_STD_MAX) * 2
    # 抠图后质检（判据与 qa_assets.py 对齐，量测缩放后成品——软边青残留只在重采样后显现）
    keyed = pa._extract_scenery(Image.open(path))
    if keyed is None:
        return 1000.0   # 抠空直接垫底
    karr = np.asarray(keyed.convert("RGBA")).astype(np.float32)
    alpha = karr[:, :, 3]
    opaque = alpha > 200
    if opaque.sum() < 64:
        return 900.0    # 前景近乎没有
    kr, kg, kb = karr[:, :, 0], karr[:, :, 1], karr[:, :, 2]
    cyan = float(((alpha > 200) & (kr < 100) & (kg > 120) & (kb > 120)).sum() / opaque.sum())
    ys, xs = np.where(opaque)
    cover = float(opaque.sum() / ((ys.max() - ys.min() + 1) * (xs.max() - xs.min() + 1)))
    cyan_pen = max(0.0, cyan - KEYED_CYAN_MAX) * 500
    cover_pen = max(0.0, KEYED_COVER_MIN - cover) * 200
    return cov_pen + bg_pen + cyan_pen + cover_pen


def pick_best() -> dict[str, list[str]]:
    """对已下载候选打分，每类取最好的 PICKS_PER_KEY 张，写 picks 文件。"""
    picks: dict[str, list[str]] = {}
    for key in SCENERY_TASKS:
        cands = sorted(
            (os.path.join(RAW_SCENERY_DIR, n) for n in os.listdir(RAW_SCENERY_DIR)
             if n.startswith(key + "_") and n.endswith(".png")))
        scored = []
        for c in cands:
            try:
                scored.append((score_candidate(c), c))
            except Exception as e:  # 坏图跳过不拖垮挑选
                print(f"[{key}] 候选 {c} 打分失败（跳过）: {e}", flush=True)
        scored.sort()
        picks[key] = [c for _, c in scored[:PICKS_PER_KEY]]
        for s, c in scored:
            print(f"[{key}] {os.path.basename(c)} 得分 {s:.1f}", flush=True)
    with open(PICKS_FILE, "w", encoding="utf-8") as f:
        json.dump(picks, f, ensure_ascii=False, indent=2)
    print(f"挑选结果已写入 {PICKS_FILE}", flush=True)
    return picks


def main() -> None:
    """入口：--pick 只重挑；否则生成 + 下载 + 挑选。"""
    if "--pick" in sys.argv:
        pick_best()
        return
    for key, prompt in SCENERY_TASKS.items():
        files = generate_one(key, prompt)
        if not files:
            raise RuntimeError(f"[{key}] 一张都没下载到")
    pick_best()


if __name__ == "__main__":
    main()
