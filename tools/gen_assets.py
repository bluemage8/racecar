"""gen_assets.py - FLUX.2 赛车游戏素材批量生成脚本.

职责：读取 Flux2_dev_api.json 模板，按素材任务表批量提交到 gpu4 ComfyUI
（http://172.16.129.193:8188），轮询 /history 下载产物到 assets/raw/。

用法：
- python gen_assets.py          一体化：提交全部任务 + 循环下载直到全部完成
- python gen_assets.py collect  仅轮询一次，下载已完成的产物

协议说明（与全局 AGENTS.md 对齐）：
- POST /prompt body={"prompt": <工作流>, "client_id": "dsh-agent"} → 返回 prompt_id
- GET /history/<prompt_id> → outputs.<node>.images[].filename
- GET /view?filename=<名>&type=output → 下载 PNG
- 出图只改：节点 6 text / 节点 47 w,h / 节点 48 steps,w,h / 节点 25 seed / 节点 9 filename_prefix
"""

from __future__ import annotations

import json
import logging
import os
import sys
import time
import urllib.request

# ─────────────────────────── 路径与常量 ───────────────────────────

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATE_FILE = r"C:\workspace\flux\Flux2_dev_api.json"  # gpu4 实测可用的 14 节点模板
STATE_FILE = os.path.join(PROJECT_ROOT, "tools", ".gen_state.json")  # prompt_id 映射持久化
RAW_DIR = os.path.join(PROJECT_ROOT, "assets", "raw")  # 原始产物归档（未抠图）

COMFY_BASE = "http://172.16.129.193:8188"
CLIENT_ID = "dsh-agent"
POLL_INTERVAL = 10  # 轮询间隔秒数
TOTAL_TIMEOUT = 25 * 60  # 整体超时：9 张 × ~1 分钟 + 余量，防死循环占卡

# ─────────────────────────── 素材任务表 ───────────────────────────
# 游戏素材清单：6 辆俯视赛车（洋红底供抠图）+ 草地/柏油无缝纹理 + 标题艺术图。
# 提示词风格按全局 AGENTS.md：英文长句、逗号分句、镜头→主体→环境→光线→质量词。

CAR_BODY = (
    "Top-down orthographic view of a single {color} racing sports car, "
    "glossy {color} paint with white racing stripes, black carbon fiber rear wing, "
    "isolated on a solid flat uniform cyan background, even studio lighting, "
    "absolutely no shadows, no gradient, no vignetting, "
    "centered composition, car pointing straight up, video game sprite, "
    "photorealistic, ultra detailed, 8k quality"
)

ASSET_TASKS = [
    {"key": "car_red",    "prompt": CAR_BODY.format(color="red"),    "size": 1024, "prefix": "Flux2_racecar2_red"},
    {"key": "car_blue",   "prompt": CAR_BODY.format(color="blue"),   "size": 1024, "prefix": "Flux2_racecar2_blue"},
    {"key": "car_yellow", "prompt": CAR_BODY.format(color="yellow"), "size": 1024, "prefix": "Flux2_racecar2_yellow"},
    {"key": "car_green",  "prompt": CAR_BODY.format(color="green"),  "size": 1024, "prefix": "Flux2_racecar2_green"},
    {"key": "car_purple", "prompt": CAR_BODY.format(color="purple"), "size": 1024, "prefix": "Flux2_racecar2_purple"},
    {"key": "car_orange", "prompt": CAR_BODY.format(color="orange"), "size": 1024, "prefix": "Flux2_racecar2_orange"},
    {"key": "grass", "prompt": (
        "Seamless tileable texture of short green summer grass lawn viewed from directly above, "
        "uniform soft daylight, no shadows, no objects, subtle natural color variation, "
        "photorealistic, ultra detailed, 8k quality"), "size": 1024, "prefix": "Flux2_racecar_grass"},
    {"key": "asphalt", "prompt": (
        "Seamless tileable texture of dark gray asphalt road surface viewed from directly above, "
        "fine aggregate speckle detail, uniform even lighting, no lane markings, no shadows, "
        "no objects, photorealistic, ultra detailed, 8k quality"), "size": 1024, "prefix": "Flux2_racecar_asphalt"},
    {"key": "title", "prompt": (
        "Dynamic aerial view of colorful racing cars speeding on a winding race track surrounded "
        "by green grass, tire marks on the asphalt, motion blur on the cars, golden afternoon "
        "sunlight, cinematic color grading, video game key art, photorealistic, ultra detailed, "
        "8k quality"), "size": 1024, "prefix": "Flux2_racecar_title"},
]

logging.basicConfig(level=logging.INFO, format="%(asctime)s [gen_assets] %(message)s")
log = logging.getLogger("gen_assets")

# ─────────────────────────── HTTP 工具 ───────────────────────────


def _http_get(url: str, timeout: int = 30):
    """GET 请求返回 JSON；失败返回 None（有意 fail-open：网络抖动不拖垮轮询主流程）。"""
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return json.load(resp)
    except Exception as exc:
        log.warning(f"GET {url} 失败：{exc}，本次降级为 None")
        return None


def _http_post_json(url: str, body: dict, timeout: int = 30):
    """POST JSON 返回响应字典；失败返回 None（有意 fail-open，由调用方决定重试）。"""
    try:
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.load(resp)
    except Exception as exc:
        log.warning(f"POST {url} 失败：{exc}，本次降级为 None")
        return None


def _download_view(filename: str, dest: str) -> bool:
    """从 /view 下载产物 PNG 到本地；成功 True / 失败 False。"""
    url = f"{COMFY_BASE}/view?filename={urllib.request.quote(filename)}&type=output"
    try:
        with urllib.request.urlopen(url, timeout=60) as resp:
            data = resp.read()
        with open(dest, "wb") as f:  # 二进制写，不需要 encoding 参数
            f.write(data)
        log.info(f"已下载 {filename} → {dest}（{len(data) // 1024} KiB）")
        return True
    except Exception as exc:
        log.warning(f"下载 {filename} 失败：{exc}")
        return False

# ─────────────────────────── 提交与收集 ───────────────────────────


def _load_state() -> dict:
    """读取本地状态文件；读不到返回空 dict（首次运行属正常）。"""
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _save_state(state: dict) -> None:
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)


def _build_workflow(task: dict, seed: int) -> dict:
    """基于模板构建单张出图工作流：只改模板约定的 5 处字段。"""
    with open(TEMPLATE_FILE, "r", encoding="utf-8") as f:
        wf = json.load(f)
    size = task["size"]
    wf["6"]["inputs"]["text"] = task["prompt"]
    wf["47"]["inputs"]["width"] = size
    wf["47"]["inputs"]["height"] = size
    # w/h 必须与节点 47 一致，否则 gpu4 上 latent 形状不匹配直接报错
    wf["48"]["inputs"]["steps"] = 20
    wf["48"]["inputs"]["width"] = size
    wf["48"]["inputs"]["height"] = size
    wf["25"]["inputs"]["noise_seed"] = seed
    wf["9"]["inputs"]["filename_prefix"] = task["prefix"]
    return wf


def submit_all(force_keys: list[str] | None = None) -> None:
    """提交全部素材任务；force_keys 指定的素材无视 done 状态强制重提交。"""
    state = _load_state()
    tasks = state.get("tasks", {})
    for i, task in enumerate(ASSET_TASKS):
        key = task["key"]
        old = tasks.get(key, {})
        if old.get("submitted") and old.get("done") and not (force_keys and key in force_keys):
            log.info(f"[{key}] 已完成，跳过提交")
            continue
        seed = 2000 + i  # 固定递进 seed，便于复现；青色背景重生成批次从 2000 起，避免与旧洋红批次同图
        wf = _build_workflow(task, seed)
        resp = _http_post_json(f"{COMFY_BASE}/prompt", {"prompt": wf, "client_id": CLIENT_ID})
        if resp is None or "prompt_id" not in resp:
            # 有意 fail-open：单张提交失败不阻断后续提交，状态留待重跑补交
            log.warning(f"[{key}] 提交失败，稍后重跑补交")
            old.update({"submitted": False, "done": False, "seed": seed})
            tasks[key] = old
            continue
        tasks[key] = {"prompt_id": resp["prompt_id"], "submitted": True, "done": False, "seed": seed}
        log.info(f"[{key}] 已提交 prompt_id={resp['prompt_id']} seed={seed}")
    state["tasks"] = tasks
    _save_state(state)


def collect_once() -> int:
    """轮询 history 下载已完成产物；返回本次新完成数量。"""
    state = _load_state()
    tasks = state.get("tasks", {})
    finished = 0
    for key, info in tasks.items():
        if info.get("done") or not info.get("submitted"):
            continue
        pid = info.get("prompt_id", "")
        hist = _http_get(f"{COMFY_BASE}/history/{pid}")
        if not hist or pid not in hist:
            continue  # 还没跑完，下轮再看
        outputs = hist[pid].get("outputs", {})
        filename = None
        for node_out in outputs.values():
            for img in node_out.get("images", []):
                if img.get("type") == "output":
                    filename = img.get("filename")
                    break
            if filename:
                break
        if not filename:
            log.warning(f"[{key}] history 有记录但无产物文件，标记失败待重跑")
            info["done"] = False
            info["failed"] = True
            continue
        os.makedirs(RAW_DIR, exist_ok=True)
        if _download_view(filename, os.path.join(RAW_DIR, f"{key}.png")):
            info["done"] = True
            info["failed"] = False
            info["file"] = filename
            finished += 1
    state["tasks"] = tasks
    _save_state(state)
    return finished


def main() -> None:
    """一体化入口：提交 → 循环收集 → 全部完成或超时退出。"""
    mode = sys.argv[1] if len(sys.argv) > 1 else "all"
    if mode == "collect":
        collect_once()
        return
    force_keys = sys.argv[2:] if mode == "retry" else None  # retry: 强制重提交指定素材
    # 先查队列负载：有人在跑就先等一轮再提交，避免挤占他人任务
    q = _http_get(f"{COMFY_BASE}/queue")
    if q is not None and (q.get("queue_running") or q.get("queue_pending")):
        log.info(f"队列繁忙（running={len(q.get('queue_running', []))} pending={len(q.get('queue_pending', []))}），等待 30 秒")
        time.sleep(30)
    submit_all(force_keys)
    start = time.time()
    while True:
        n = collect_once()
        state = _load_state()
        tasks = state.get("tasks", {})
        done_cnt = sum(1 for v in tasks.values() if v.get("done"))
        total = len(ASSET_TASKS)
        log.info(f"进度 {done_cnt}/{total}（本轮新完成 {n}）")
        if done_cnt >= total:
            log.info("全部素材生成完成")
            break
        if time.time() - start > TOTAL_TIMEOUT:
            # 有意 fail-open：超时退出不占卡，未完成部分重跑脚本补交
            log.warning("整体超时退出，未完成的素材重跑本脚本补交")
            break
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    main()
