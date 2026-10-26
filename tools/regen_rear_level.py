# -*- coding: utf-8 -*-
"""regen_rear_level.py - 重新生成 6 色车尾贴图：真·平视正后方视角.

背景：旧提示词写 "Rear three-quarter view ... seen from behind and slightly
above"，生成的候选全部是高 3/4 视角，车头（前轮+进气盒）从尾翼上方探出，
游戏里读作"车头抬起、前轮不着地"。

本脚本：改提示词为平视正后方（车头完全被车身遮挡），6 色并行提交 t2i 任务，
轮询下载全部候选到 assets/raw_fp2/。生成完后人工目检挑选（比启发式判据可靠），
再用 process_assets 的抠图函数处理。

用法：python tools/regen_rear_level.py
"""
import json
import os
import sys
import time
import urllib.request

# SSLKEYLOGFILE 全局指向 C:\sslkeys_pp.log（不可写）会让 ssl 模块抛
# PermissionError 拖垮所有请求 —— 覆盖到临时目录
os.environ['SSLKEYLOGFILE'] = os.path.join(os.environ.get('TEMP', '/tmp'), 'sslkeys_regen.log')

sys.stdout.reconfigure(encoding='utf-8', errors='replace')

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gen_scenery as gs   # 复用网络层

BASE_URL = gs.BASE_URL
RAW_DIR = r'C:\workspace\racecar\assets\raw_fp2'
POLL_S = 5
TIMEOUT_S = 1200

COLORS = ('red', 'blue', 'yellow', 'green', 'purple', 'orange')

# 平视正后方提示词：明确要求车头完全被遮挡、低机位、只有车尾可见
_REAR_TMPL = (
    "Straight rear view of a sleek {color} formula-style racing car, "
    "photographed directly from behind at low ground-level camera angle, "
    "the entire front of the car including front wheels completely hidden "
    "behind the bodywork and rear wing, only the rear of the car is visible, "
    "glossy painted bodywork, prominent large rear wing, glowing red "
    "taillights, wide racing slick rear tires touching the ground, isolated "
    "on a solid flat uniform cyan background, even studio lighting, "
    "absolutely no shadows, centered composition, video game sprite, "
    "photorealistic, ultra detailed, 8k quality"
)


def submit(prompt: str) -> str:
    r = gs._http_json(f'{BASE_URL}/api/t2i', {'prompt': prompt})
    return r['job_id']


def main() -> None:
    os.makedirs(RAW_DIR, exist_ok=True)
    # 并行提交 6 个任务
    jobs = {}
    for c in COLORS:
        try:
            jid = submit(_REAR_TMPL.format(color=c))
            jobs[c] = jid
            print(f'[{c}] job_id={jid}', flush=True)
        except Exception as e:
            print(f'[{c}] 提交失败: {e}', flush=True)
    if not jobs:
        print('全部提交失败')
        sys.exit(1)

    # 轮询全部
    t0 = time.time()
    done = set()
    while len(done) < len(jobs) and time.time() - t0 < TIMEOUT_S:
        for c, jid in jobs.items():
            if c in done:
                continue
            try:
                s = gs._http_json(f'{BASE_URL}/api/t2i/status/{jid}')
            except Exception as e:
                print(f'[{c}] 状态查询失败（重试）: {e}', flush=True)
                continue
            status = s.get('status')
            if status in ('done', 'stopped'):
                urls = s.get('images') or []
                print(f'[{c}] {status}，共 {len(urls)} 张，下载中 …', flush=True)
                for i, u in enumerate(urls):
                    dest = os.path.join(RAW_DIR, f'car_rear_{c}_{i}.png')
                    try:
                        gs._download(gs._abs_url(u), dest)
                    except Exception as e:
                        print(f'[{c}] 第 {i} 张下载失败: {e}', flush=True)
                done.add(c)
            elif status == 'failed':
                print(f'[{c}] 生成失败: {s.get("error")}', flush=True)
                done.add(c)
        time.sleep(POLL_S)

    print(f'\n完成 {len(done)}/{len(jobs)}，耗时 {int(time.time() - t0)}s')
    for c in COLORS:
        n = len([f for f in os.listdir(RAW_DIR) if f.startswith(f'car_rear_{c}_')])
        print(f'  {c}: {n} 张')


if __name__ == '__main__':
    main()
