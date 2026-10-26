"""gen_fp_assets.py - 通过 8080 FLUX.2 工作台生成第一视角模式所需素材候选图.

职责：
- 第一视角（伪 3D 公路渲染）需要两类新素材：
  1) 6 色「车尾视图」赛车精灵 —— 玩家在路上看到的前车 / 后视镜里的车
  2) 树/灌木/石头「侧视图」装饰 billboard —— 俯视图当路边立牌会失真
- 依次提交 t2i 任务（青底 + 无阴影提示词，与既有抠图管线兼容），轮询下载
  全部 9 张候选，程序化打分挑选，写 tools/.fp_picks.json 供
  process_assets.py 的 fp 流程使用

用法：
- python gen_fp_assets.py          全流程（生成 + 下载 + 挑选）
- python gen_fp_assets.py --pick   跳过生成，只对已下载候选重新打分挑选
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.request

import gen_scenery as gs   # 同目录：复用网络层与打分逻辑

# ─────────────────────────── 路径与常量 ───────────────────────────

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_FP_DIR = os.path.join(PROJECT_ROOT, "assets", "raw_fp")
PICKS_FILE = os.path.join(PROJECT_ROOT, "tools", ".fp_picks.json")

POLL_INTERVAL_S = 5
JOB_TIMEOUT_S = 900

# 车尾视图公共提示词骨架：颜色词替换生成 6 色，风格统一
_REAR_TMPL = (
    "Rear three-quarter view of a sleek {color} formula-style racing car, "
    "glossy painted bodywork, prominent rear wing, glowing red taillights, "
    "wide racing slick tires, seen from behind and slightly above, isolated "
    "on a solid flat uniform cyan background, even studio lighting, "
    "absolutely no shadows, centered composition, video game sprite, "
    "photorealistic, ultra detailed, 8k quality"
)

# 任务注册表：key → (提示词, 挑选张数)。车尾每色 1 张，侧视装饰每类 3 张（多样性）
FP_TASKS: dict[str, tuple[str, int]] = {
    **{f"car_rear_{c}": (_REAR_TMPL.format(color=c), 1) for c in (
        "red", "blue", "yellow", "green", "purple", "orange")},
    "tree_side": (
        "Side view of a single lush green leafy tree with a full round "
        "canopy and a sturdy brown trunk, seen from ground level, isolated "
        "on a solid flat uniform cyan background, even studio lighting, "
        "absolutely no shadows, centered composition, video game sprite, "
        "photorealistic, ultra detailed, 8k quality", 3),
    "bush_side": (
        "Side view of a cluster of small round green bushes with tiny red "
        "and yellow flowers, seen from ground level, isolated on a solid "
        "flat uniform cyan background, even studio lighting, absolutely no "
        "shadows, centered composition, video game sprite, photorealistic, "
        "ultra detailed, 8k quality", 3),
    "rock_side": (
        "Side view of a large gray granite boulder with moss patches, seen "
        "from ground level, isolated on a solid flat uniform cyan "
        "background, even studio lighting, absolutely no shadows, centered "
        "composition, video game sprite, photorealistic, ultra detailed, "
        "8k quality", 3),
}


def generate_one(key: str, prompt: str) -> list[str]:
    """提交一个 t2i 任务并等待完成，下载候选到 raw_fp/<key>_<n>.png。"""
    os.makedirs(RAW_FP_DIR, exist_ok=True)
    print(f"[{key}] 提交生成任务 …", flush=True)
    r = gs._http_json(f"{gs.BASE_URL}/api/t2i", {"prompt": prompt})
    job_id = r["job_id"]
    print(f"[{key}] job_id={job_id} seed={r.get('seed')}，轮询中 …", flush=True)
    t0 = time.time()
    files: list[str] = []
    while time.time() - t0 < JOB_TIMEOUT_S:
        s = gs._http_json(f"{gs.BASE_URL}/api/t2i/status/{job_id}")
        status = s.get("status")
        if status == "done" or status == "stopped":
            urls = s.get("images") or []
            print(f"[{key}] {status}，共 {len(urls)} 张，开始下载", flush=True)
            for i, u in enumerate(urls):
                dest = os.path.join(RAW_FP_DIR, f"{key}_{i}.png")
                try:
                    gs._download(gs._abs_url(u), dest)
                    files.append(dest)
                except Exception as e:  # 单张失败不拖垮整批
                    print(f"[{key}] 第 {i} 张下载失败（跳过）: {e}", flush=True)
            return files
        if status == "failed":
            raise RuntimeError(f"[{key}] 生成失败: {s.get('error')}")
        if int(time.time() - t0) % 30 < POLL_INTERVAL_S:
            print(f"[{key}] … {s.get('done', 0)}/{s.get('total', 9)} "
                  f"已 {int(time.time() - t0)}s", flush=True)
        time.sleep(POLL_INTERVAL_S)
    raise RuntimeError(f"[{key}] 超时（{JOB_TIMEOUT_S}s）")


def pick_best() -> dict[str, list[str]]:
    """对已下载候选打分挑选，写 picks 文件（车尾每色 1 张，装饰每类 3 张）。"""
    picks: dict[str, list[str]] = {}
    for key, (_, n_pick) in FP_TASKS.items():
        cands = sorted(
            (os.path.join(RAW_FP_DIR, f) for f in os.listdir(RAW_FP_DIR)
             if f.startswith(key + "_") and f.endswith(".png")))
        scored = []
        for c in cands:
            try:
                # 打分复用 gen_scenery.score_candidate（抠图后青残留/覆盖率
                # 判据与 qa_assets 对齐；车尾与侧视装饰同为青底精灵，通用）
                scored.append((gs.score_candidate(c), c))
            except Exception as e:
                print(f"[{key}] 候选 {c} 打分失败（跳过）: {e}", flush=True)
        scored.sort()
        picks[key] = [c for _, c in scored[:n_pick]]
        for s, c in scored:
            print(f"[{key}] {os.path.basename(c)} 得分 {s:.1f}", flush=True)
    with open(PICKS_FILE, "w", encoding="utf-8") as f:
        json.dump(picks, f, ensure_ascii=False, indent=2)
    print(f"挑选结果已写入 {PICKS_FILE}", flush=True)
    return picks


def main() -> None:
    """入口：--pick 只重挑；否则逐任务生成 + 下载 + 挑选。"""
    if "--pick" in sys.argv:
        pick_best()
        return
    for key, (prompt, _) in FP_TASKS.items():
        files = generate_one(key, prompt)
        if not files:
            raise RuntimeError(f"[{key}] 一张都没下载到")
    pick_best()


if __name__ == "__main__":
    main()
