"""process_assets.py - 赛车游戏素材后处理脚本.

职责：把 assets/raw/ 下 FLUX.2 原始产物加工成游戏可直接使用的素材：
- 6 辆赛车：青色底 → 透明 PNG（边缘采样实际背景色 + flood fill 连通删除 + 分级软 alpha
  + 车内残留去色 + 朝向统一 + 居中缩放）
- 草地 / 柏油：偏移混合无缝化，保证 createPattern 平铺无明显接缝
- 标题图：缩放拷贝
- 装饰（树/灌木/石头）：读 tools/.scenery_picks.json 挑选结果（gen_scenery.py 产物），
  同一套青底抠图 → 透明 PNG，长边缩到 256，写 assets/scenery/ + manifest.json

用法：
- python process_assets.py          处理全部素材（车朝向读 tools/.car_rotate.json，若存在）
- python process_assets.py car_red  只处理指定素材
- python process_assets.py scenery  只处理装饰（挑选文件缺失则告警跳过）
- python process_assets.py fp       只处理第一视角素材（车尾 + 侧视装饰）
"""

from __future__ import annotations

import json
import logging
import os
import sys

import numpy as np
from PIL import Image, ImageFilter

# ─────────────────────────── 路径与常量 ───────────────────────────

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_DIR = os.path.join(PROJECT_ROOT, "assets", "raw")          # FLUX.2 原始产物
CARS_DIR = os.path.join(PROJECT_ROOT, "assets", "cars")        # 处理后的透明车图
ASSETS_DIR = os.path.join(PROJECT_ROOT, "assets")              # 纹理与标题图
SCENERY_DIR = os.path.join(PROJECT_ROOT, "assets", "scenery")  # 处理后的装饰精灵
FP_DIR = os.path.join(PROJECT_ROOT, "assets", "fp")            # 第一视角素材（车尾 + 侧视装饰）
FP_REAR_DIR = os.path.join(FP_DIR, "cars_rear")                # AI 车尾 billboard
FP_SCENERY_DIR = os.path.join(FP_DIR, "scenery")               # 侧视装饰 billboard
ROTATE_FILE = os.path.join(PROJECT_ROOT, "tools", ".car_rotate.json")     # 每车顺时针旋转角（视觉检查后修正）
PICKS_FILE = os.path.join(PROJECT_ROOT, "tools", ".scenery_picks.json")   # gen_scenery.py 的挑选结果
FP_PICKS_FILE = os.path.join(PROJECT_ROOT, "tools", ".fp_picks.json")     # gen_fp_assets.py 的挑选结果

FALLBACK_KEY = np.array([0.0, 255.0, 255.0])  # 边缘采样失败时的兜底 key 色（纯青）
T_THROUGH = 150.0   # flood fill 可通过阈值：与背景色距离低于此值的连通区域视为背景
T_SOLID = 110.0     # 实心前景阈值：非背景区域中距离高于此值完全不透明
T_KEEP = 40.0       # 贴车身残留的最低距离：低于此值全透明（分级软 alpha 下限）
CAR_OUT_SIZE = 512                       # 输出车图尺寸（游戏用足够，减小体积）
CAR_FILL_RATIO = 0.74                    # 车身长边占输出画布比例
SCENERY_OUT = 256                        # 装饰精灵长边输出尺寸（游戏最大绘制 ~260 单位）
FP_REAR_OUT = 512                        # 车尾 billboard 长边（近景放大仍清晰）
TEXTURE_OUT = 1024                       # 纹理输出尺寸
BLEND_BAND = 0.18                        # 无缝化融合带宽度（占边长比例）

CAR_KEYS = ["car_red", "car_blue", "car_yellow", "car_green", "car_purple", "car_orange"]
TEXTURE_KEYS = ["grass", "asphalt"]
ALL_KEYS = CAR_KEYS + TEXTURE_KEYS + ["title"]

logging.basicConfig(level=logging.INFO, format="%(asctime)s [process_assets] %(message)s")
log = logging.getLogger("process_assets")

# ─────────────────────────── 背景色采样 ───────────────────────────


def _sample_edge_key(arr: np.ndarray) -> np.ndarray:
    """从图像四角 + 四边中点各采样一块小区域，取中位数作为实际背景色。

    为什么不假设固定青色：FLUX 生成的背景存在暗角/亮度波动，实测边缘实际色
    比理论纯色更可靠；中位数可抗单块异常（如角上混入车身）。
    """
    h, w, _ = arr.shape
    band = max(8, min(h, w) // 20)  # 采样带宽：约 5% 边长
    patches = [
        arr[:band, :band].reshape(-1, 3),          # 左上角
        arr[:band, -band:].reshape(-1, 3),         # 右上角
        arr[-band:, :band].reshape(-1, 3),         # 左下角
        arr[-band:, -band:].reshape(-1, 3),        # 右下角
        arr[:band, w // 2 - band:w // 2 + band].reshape(-1, 3),   # 上边中点
        arr[-band:, w // 2 - band:w // 2 + band].reshape(-1, 3),  # 下边中点
        arr[h // 2 - band:h // 2 + band, :band].reshape(-1, 3),   # 左边中点
        arr[h // 2 - band:h // 2 + band, -band:].reshape(-1, 3),  # 右边中点
    ]
    all_px = np.concatenate(patches, axis=0)
    key = np.median(all_px, axis=0)
    return key

# ─────────────────────────── 汽车抠图 ───────────────────────────


def _flood_from_edges(passable: np.ndarray) -> np.ndarray:
    """从图像边缘所有可通行像素做泛洪传播（numpy 位移实现），返回背景连通域。"""
    h, w = passable.shape
    bg = np.zeros((h, w), dtype=bool)
    frontier = np.zeros((h, w), dtype=bool)
    frontier[0, :] = passable[0, :]
    frontier[-1, :] |= passable[-1, :]
    frontier[:, 0] |= passable[:, 0]
    frontier[:, -1] |= passable[:, -1]
    prev_sum = -1
    while True:
        bg |= frontier
        s = int(bg.sum())
        if s == prev_sum:  # 一轮无新增 = 传播收敛
            break
        prev_sum = s
        shifted = np.zeros_like(frontier)
        shifted[1:, :] |= frontier[:-1, :]
        shifted[:-1, :] |= frontier[1:, :]
        shifted[:, 1:] |= frontier[:, :-1]
        shifted[:, :-1] |= frontier[:, 1:]
        frontier = shifted & passable & ~bg
    return bg


def _cyan_mask(rgb: np.ndarray, alpha: np.ndarray | None = None) -> np.ndarray:
    """青色系像素掩码（G、B 均高且 R 低、G≈B）。

    相对判据：G/B 均超 R 至少 25 且 |G-B|<30（青色特征 G≈B）。
    绝对阈值 g>120 会漏暗青：车尾图底边残留中位 rgb(8,80,95)、占底带
    35-50%（实车渲染中车底出现青色发光条，即"漂浮感"来源之一）。

    alpha 提供时用"路面合成视角"：半透明像素实际混入灰色路面
    （rgb×a + 107×(1-a)）才是渲染中用户看到的颜色。sprite 本体 RGB
    不是青（如 (2,92,138) |G-B|=46 被跳过），混入灰路面后被压缩成青
    （实测 (44,98,126) |G-B|=28）——车底青色光晕来源。
    """
    a = np.ones(rgb.shape[:2], dtype=np.float32) if alpha is None else alpha
    comp = rgb * a[:, :, None] + 107.0 * (1.0 - a[:, :, None])
    r, g, b = comp[:, :, 0], comp[:, :, 1], comp[:, :, 2]
    return (
        (g > 40) & (b > 40) & (np.abs(g - b) < 30)
        & (r < g - 25) & (r < b - 25)
    )


def _desat_cyan(rgba: Image.Image) -> Image.Image:
    """成品级青残留去色兜底：对（缩放后的）RGBA 按同一判据再压一次灰。

    缩放重采样仍会"制造"青色（car_rear_blue 实测 keying 后 0%、预乘缩放
    + 预乘羽化后仍 1.48%，且青像素全部满足去色判据却存活——重采样半透明
    混合中源头难以根除）。在成品上二次去色，无论源头在哪都保证结果干净。
    仅处理 alpha>13（≈alpha_f 0.05，与 _key_out_rgba 掩码哲学一致）的可见像素。
    """
    arr = np.asarray(rgba).astype(np.float32)
    m = (arr[:, :, 3] > 13)[:, :, None] & np.stack(
        [_cyan_mask(arr[:, :, :3], arr[:, :, 3] / 255.0)] * 3, axis=2)
    gray = np.stack([arr[:, :, 1]] * 3, axis=2)
    rgb = np.where(m, gray, arr[:, :, :3])
    return Image.fromarray(np.dstack([rgb, arr[:, :, 3]]).astype(np.uint8), "RGBA")


def _key_out_rgba(src: Image.Image) -> Image.Image | None:
    """青色底图 → 透明 RGBA（抠图核心，车与装饰共用）。

    流程：采样背景色 → 泛洪删除背景 → 分级软 alpha → 前景青残留去色 → 羽化 → 裁 bbox。
    返回裁剪后的 RGBA；整图被抠空时返回 None（调用方决定兜底）。
    """
    img = src.convert("RGB")
    arr = np.asarray(img).astype(np.float32)
    h, w, _ = arr.shape
    # 1) 边缘采样实际背景色（不假设固定青，抗暗角/亮度波动）
    key = _sample_edge_key(arr)
    dist = np.sqrt(((arr - key) ** 2).sum(axis=2))
    # 2) 泛洪删除与边缘连通的背景（前景内部不连通，即使局部接近背景色也不受影响）
    bg = _flood_from_edges(dist < T_THROUGH)
    if bg[h // 2, w // 2] or bg.sum() < h * w * 0.2:
        # 有意 fail-open：背景占据中心或过少说明采样异常，退回兜底青色重试一次
        log.warning(f"背景采样异常（key={key.astype(int).tolist()} 中心为背景={bool(bg[h//2, w//2])}），退回兜底纯青")
        key = FALLBACK_KEY
        dist = np.sqrt(((arr - key) ** 2).sum(axis=2))
        bg = _flood_from_edges(dist < T_THROUGH)
    # 3) 分级软 alpha：背景全透明；实心前景不透明；贴前景的暗青残留按距离线性过渡
    alpha_f = np.where(
        bg,
        0.0,
        np.clip((dist - T_KEEP) / (T_SOLID - T_KEEP), 0.0, 1.0),
    )
    # 4) 前景内青色系残留去色（G、B 均高且 R 低 → 压到 G 灰度），消除边缘青色光晕
    #    绝对阈值 g>120 会漏暗青：车尾图底边残留中位 rgb(8,80,95)、占底带
    #    35-50%（实车渲染中车底出现青色发光条，即"漂浮感"来源之一）。
    #    改相对判据：G/B 均超 R 至少 25 且 |G-B|<30（青色特征 G≈B）。
    #    对 6 车色与装饰安全：蓝/紫车 |G-B|≥50、绿树/绿车 B 低、白/灰与
    #    刹车灯 R 高、岩石暗部 R 不低于 B-25 均不满足。
    #    掩码含软边缘环 alpha_f > 0.05：否则缩放重采样会把软边青色像素
    #    推过不透明阈值，成品里留下青边（rock_0 实测 0.54% 青残留即此来源）
    # 4) 前景内青色系残留去色（判据见 _cyan_mask），消除边缘青色光晕；
    #    掩码含软边缘环 alpha_f > 0.05：否则缩放重采样会把软边青色像素
    #    推过不透明阈值，成品里留下青边（rock_0 实测 0.54% 青残留即此来源）
    fg = ~bg & (alpha_f > 0.05)
    cyanish = fg & _cyan_mask(arr, alpha_f)
    gray = np.stack([arr[:, :, 1]] * 3, axis=2)
    arr = np.where(np.stack([cyanish] * 3, axis=2), gray, arr)
    # 5) 轻微高斯羽化，弱化锯齿。羽化前先预乘（RGB×alpha）：非预乘时羽化
    #    只抹 alpha，会把 alpha 抹进背景区，背景像素 RGB 仍是亮青
    #    （去色掩码只覆盖前景），缩放重采样把它混入成品边缘 → 青色发光条
    #    （car_rear_blue 实测 keying 后成品 0% 青、缩放后 1.48% 即此来源）。
    #    预乘后颜色随 alpha 加权扩散，背景侧贡献为 0，无渗色；除回时
    #    alpha 过小处直接置 0（不可见，避免除小数噪声放大）。
    premul = np.dstack([arr * alpha_f[:, :, None], alpha_f * 255.0]).astype(np.uint8)
    blurred = np.asarray(
        Image.fromarray(premul, "RGBA").filter(ImageFilter.GaussianBlur(0.8))
    ).astype(np.float32)
    alpha = blurred[:, :, 3] / 255.0
    rgb = np.where(alpha[:, :, None] > 0.004,
                   blurred[:, :, :3] / np.maximum(alpha, 0.004)[:, :, None], 0.0)
    out = np.dstack([rgb, alpha * 255.0]).astype(np.uint8)
    rgba = Image.fromarray(out, "RGBA")
    # 6) 裁剪到不透明包围盒
    bbox = rgba.getbbox()
    if bbox is None:
        return None
    return rgba.crop(bbox)


def _resize_premul(rgba: Image.Image, new_size: tuple[int, int]) -> Image.Image:
    """预乘 alpha 缩放：先 RGB×alpha 再 LANCZOS、后除回。

    非预乘 RGBA 缩放的缺陷：LANCZOS 对 RGB/A 各通道独立重采样，半透明
    青边像素的 RGB 以全权重参与混合，成品边缘出现青色发光条
    （car_rear_blue 实测 keying 后青残留 0%、缩放后 1.48% 即此来源）。
    预乘后混合线性正确，无渗色；除回时 alpha 过小处直接置 0（不可见）。
    """
    arr = np.asarray(rgba).astype(np.float32)
    alpha = arr[:, :, 3:4] / 255.0
    premul = arr.copy()
    premul[:, :, :3] = arr[:, :, :3] * alpha
    pm = Image.fromarray(premul.astype(np.uint8), "RGBA")
    out = np.asarray(pm.resize(new_size, Image.LANCZOS)).astype(np.float32)
    a = out[:, :, 3:4]
    rgb = np.where(a > 0.5, out[:, :, :3] * 255.0 / np.maximum(a, 0.5), 0.0)
    return Image.fromarray(np.dstack([rgb, out[:, :, 3]]).astype(np.uint8), "RGBA")


def _extract_car(src: Image.Image, rotate_deg: float) -> Image.Image:
    """青色底图 → 透明车图：抠图核心 + 旋转统一朝向 + 居中缩放到方形画布。"""
    rgba = _key_out_rgba(src)
    if rgba is None:
        # 有意 fail-open：整图被抠空时保留原图并告警，便于发现生成失败
        log.warning("抠图结果为空，保留原图（请检查生成质量）")
        return src.convert("RGBA")
    # 7) 按配置旋转统一朝向（车头朝上）
    if rotate_deg:
        rgba = rgba.rotate(rotate_deg, expand=True, resample=Image.BICUBIC)
    # 8) 居中缩放：车身长边 = CAR_FILL_RATIO × 输出画布
    scale = CAR_OUT_SIZE * CAR_FILL_RATIO / max(rgba.size)
    new_size = (max(1, round(rgba.size[0] * scale)), max(1, round(rgba.size[1] * scale)))
    rgba = _desat_cyan(_resize_premul(rgba, new_size))
    canvas = Image.new("RGBA", (CAR_OUT_SIZE, CAR_OUT_SIZE), (0, 0, 0, 0))
    canvas.paste(rgba, ((CAR_OUT_SIZE - new_size[0]) // 2, (CAR_OUT_SIZE - new_size[1]) // 2), rgba)
    return canvas


def _extract_scenery(src: Image.Image, out_size: int = SCENERY_OUT) -> Image.Image | None:
    """青色底图 → 装饰精灵：抠图核心 + 长边缩到 out_size（保持纵横比，不垫方画布）。

    第一视角版同样用它处理车尾图（out_size=FP_REAR_OUT）：渲染端按纵横比绘制，
    垫方画布反而会把矮宽的车尾拉高。
    """
    rgba = _key_out_rgba(src)
    if rgba is None:
        return None
    scale = out_size / max(rgba.size)
    new_size = (max(1, round(rgba.size[0] * scale)), max(1, round(rgba.size[1] * scale)))
    return _desat_cyan(_resize_premul(rgba, new_size))

# ─────────────────────────── 纹理无缝化 ───────────────────────────


def _make_seamless(src: Image.Image) -> Image.Image:
    """偏移半尺寸 + 边缘融合带：接缝处原图与平移图线性混合，消除平铺硬接缝。"""
    arr = np.asarray(src.convert("RGB")).astype(np.float32)
    h, w, _ = arr.shape
    rolled = np.roll(np.roll(arr, h // 2, axis=0), w // 2, axis=1)
    # 平滑窗：中心 1、边缘 0，过渡带 BLEND_BAND
    y = (np.arange(h) / h) % 1.0
    x = (np.arange(w) / w) % 1.0
    wy = np.clip(np.minimum(y, 1 - y) / BLEND_BAND, 0, 1)
    wx = np.clip(np.minimum(x, 1 - x) / BLEND_BAND, 0, 1)
    mask = wy[:, None] * wx[None, :]
    out = arr * mask[:, :, None] + rolled * (1 - mask[:, :, None])
    return Image.fromarray(out.astype(np.uint8), "RGB")

# ─────────────────────────── 主流程 ───────────────────────────


def _load_rotations() -> dict:
    """读取每车旋转角配置；读不到按全 0 处理（首次运行属正常）。"""
    try:
        with open(ROTATE_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def process_one(key: str, rotations: dict) -> bool:
    """处理单个素材；成功 True / 源图缺失 False。"""
    src_path = os.path.join(RAW_DIR, f"{key}.png")
    if not os.path.exists(src_path):
        log.warning(f"[{key}] 源图不存在，跳过")
        return False
    src = Image.open(src_path)
    if key in CAR_KEYS:
        out = _extract_car(src, float(rotations.get(key, 0)))
        os.makedirs(CARS_DIR, exist_ok=True)
        dest = os.path.join(CARS_DIR, f"{key}.png")
    elif key in TEXTURE_KEYS:
        out = _make_seamless(src)
        dest = os.path.join(ASSETS_DIR, f"{key}.png")
    else:  # title 直接缩放拷贝
        out = src.convert("RGB").resize((TEXTURE_OUT, TEXTURE_OUT), Image.LANCZOS)
        dest = os.path.join(ASSETS_DIR, f"{key}.png")
    out.save(dest)
    log.info(f"[{key}] 处理完成 → {dest}")
    return True


def process_scenery() -> bool:
    """装饰处理：读挑选文件 → 逐张抠图缩放 → 写 assets/scenery/ + manifest.json。

    manifest 结构与 web/game.js loadAssets 对齐：{"files": [{"type", "file"}, ...]}。
    挑选文件缺失（gen_scenery.py 未跑）时告警返回 False，不拖垮其它素材处理。
    """
    try:
        with open(PICKS_FILE, "r", encoding="utf-8") as f:
            picks: dict = json.load(f)
    except Exception:
        log.warning(f"[scenery] 挑选文件不存在或损坏（{PICKS_FILE}），跳过装饰处理")
        return False
    os.makedirs(SCENERY_DIR, exist_ok=True)
    files = []
    for stype in ("tree", "bush", "rock"):
        for i, path in enumerate(picks.get(stype, [])):
            if not os.path.exists(path):
                log.warning(f"[scenery] 候选缺失 {path}")
                continue
            out = _extract_scenery(Image.open(path))
            if out is None:
                log.warning(f"[scenery] 抠图为空，跳过 {path}")
                continue
            fname = f"{stype}_{i + 1}.png"
            out.save(os.path.join(SCENERY_DIR, fname))
            files.append({"type": stype, "file": fname})
            log.info(f"[scenery] {fname} 处理完成（{out.size[0]}×{out.size[1]}）")
    if not files:
        log.warning("[scenery] 没有任何装饰产物")
        return False
    with open(os.path.join(SCENERY_DIR, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump({"files": files}, f, ensure_ascii=False, indent=2)
    log.info(f"[scenery] manifest.json 写入 {len(files)} 条")
    return True


def process_fp() -> bool:
    """第一视角素材处理：读 .fp_picks.json → 车尾/侧视装饰抠图 → 写 assets/fp/。

    manifest 结构与 web/game.js loadAssets 对齐：
    {"cars": [{"key": "car_red", "file": "car_rear_red.png"}, ...],
     "scenery": [{"type": "tree", "file": "tree_side_1.png"}, ...]}
    挑选文件缺失（gen_fp_assets.py 未跑完）时告警返回 False，不拖垮其它流程。
    """
    try:
        with open(FP_PICKS_FILE, "r", encoding="utf-8") as f:
            picks: dict = json.load(f)
    except Exception:
        log.warning(f"[fp] 挑选文件不存在或损坏（{FP_PICKS_FILE}），跳过第一视角素材处理")
        return False
    os.makedirs(FP_REAR_DIR, exist_ok=True)
    os.makedirs(FP_SCENERY_DIR, exist_ok=True)
    cars, scenery = [], []
    for key, paths in sorted(picks.items()):
        for i, path in enumerate(paths):
            if not os.path.exists(path):
                log.warning(f"[fp] 候选缺失 {path}")
                continue
            out_size = FP_REAR_OUT if key.startswith("car_rear_") else SCENERY_OUT
            out = _extract_scenery(Image.open(path), out_size)
            if out is None:
                log.warning(f"[fp] 抠图为空，跳过 {path}")
                continue
            if key.startswith("car_rear_"):
                # picks 键 car_rear_red → manifest 键 car_red（与 CAR_DEFS.key 对齐）
                fname = f"{key}.png"
                out.save(os.path.join(FP_REAR_DIR, fname))
                cars.append({"key": key.replace("car_rear_", "car_"), "file": fname})
            else:
                # tree_side/bush_side/rock_side → type=tree/bush/rock
                stype = key.replace("_side", "")
                fname = f"{key}_{i + 1}.png"
                out.save(os.path.join(FP_SCENERY_DIR, fname))
                scenery.append({"type": stype, "file": fname})
            log.info(f"[fp] {fname} 处理完成（{out.size[0]}×{out.size[1]}）")
    if not cars and not scenery:
        log.warning("[fp] 没有任何第一视角素材产物")
        return False
    with open(os.path.join(FP_DIR, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump({"cars": cars, "scenery": scenery}, f, ensure_ascii=False, indent=2)
    log.info(f"[fp] manifest.json 写入 {len(cars)} 车 + {len(scenery)} 装饰")
    return True


def main() -> None:
    """入口：处理全部素材或指定素材（scenery/fp 关键字触发对应流程）。"""
    raw_args = sys.argv[1:]
    do_scenery = "scenery" in raw_args
    do_fp = "fp" in raw_args
    args = [a for a in raw_args if a not in ("scenery", "fp")]
    if (do_scenery or do_fp) and not args:  # 只显式处理装饰/第一视角素材
        if do_scenery:
            process_scenery()
        if do_fp:
            process_fp()
        return
    rotations = _load_rotations()
    keys = args if args else ALL_KEYS
    ok = [k for k in keys if process_one(k, rotations)]
    msg = f"处理完成 {len(ok)}/{len(keys)}：{', '.join(ok) if ok else '无'}"
    # 显式要求，或无参全量跑时，一并处理装饰与第一视角素材
    if do_scenery or not raw_args:
        if process_scenery():
            msg += " + scenery"
    if do_fp or not raw_args:
        if process_fp():
            msg += " + fp"
    log.info(msg)


if __name__ == "__main__":
    main()
