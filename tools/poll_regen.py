# -*- coding: utf-8 -*-
"""查询 6 个重生成任务的状态；完成的下载候选。"""
import os
import sys
import time

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
os.environ['SSLKEYLOGFILE'] = os.path.join(os.environ.get('TEMP', '/tmp'), 'sslkeys_regen.log')

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gen_scenery as gs

RAW_DIR = r'C:\workspace\racecar\assets\raw_fp2'
JOBS = {
    'red': '6156e545f6be', 'blue': '1499071bf7db', 'yellow': 'e95287524ba7',
    'green': '2b96d798f61d', 'purple': '55aaa3696e90', 'orange': '75e72cbd0735',
}

done = set()
t0 = time.time()
while len(done) < len(JOBS) and time.time() - t0 < 1500:
    for c, jid in JOBS.items():
        if c in done:
            continue
        try:
            s = gs._http_json(f'{gs.BASE_URL}/api/t2i/status/{jid}')
        except Exception as e:
            print(f'[{c}] 查询失败: {e}', flush=True)
            continue
        status = s.get('status')
        info = f"{s.get('done', '?')}/{s.get('total', '?')}"
        if status in ('done', 'stopped'):
            urls = s.get('images') or []
            print(f'[{c}] {status} {info}，{len(urls)} 张，下载中 …', flush=True)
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
        else:
            print(f'[{c}] {status} {info}', flush=True)
    if len(done) < len(JOBS):
        time.sleep(10)

print(f'\n完成 {len(done)}/{len(JOBS)}')
for c in JOBS:
    d = os.path.join(RAW_DIR)
    if os.path.isdir(d):
        n = len([f for f in os.listdir(d) if f.startswith(f'car_rear_{c}_')])
        print(f'  {c}: {n} 张已下载')
