# -*- coding: utf-8 -*-
"""分批重生成车尾贴图（2 个任务/批，避免服务端 30 分钟超时）。

用法：python tools/regen_batch.py red blue
      python tools/regen_batch.py yellow green [--reuse key1=job_id key2=job_id]
"""
import os
import sys
import time

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
os.environ['SSLKEYLOGFILE'] = os.path.join(os.environ.get('TEMP', '/tmp'), 'sslkeys_regen.log')

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gen_scenery as gs

RAW_DIR = r'C:\workspace\racecar\assets\raw_fp2'
os.makedirs(RAW_DIR, exist_ok=True)

# 与 regen_rear_level.py 相同的平视提示词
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

POLL_S = 5
TIMEOUT_S = 1700


def main() -> None:
    colors = [a for a in sys.argv[1:] if not a.startswith('-') and '=' not in a]
    # --reuse key=job_id 复用已提交任务
    reuse = {}
    for a in sys.argv[1:]:
        if a.startswith('reuse:'):
            for kv in a[6:].split(','):
                k, v = kv.split('=')
                reuse[k] = v

    jobs = {}
    for c in colors:
        if c in reuse:
            jobs[c] = reuse[c]
            print(f'[{c}] 复用已提交任务 {reuse[c]}', flush=True)
            continue
        try:
            r = gs._http_json(f'{gs.BASE_URL}/api/t2i', {'prompt': _REAR_TMPL.format(color=c)})
            jobs[c] = r['job_id']
            print(f'[{c}] job_id={jobs[c]}', flush=True)
        except Exception as e:
            print(f'[{c}] 提交失败: {e}', flush=True)

    done = set()
    t0 = time.time()
    while len(done) < len(jobs) and time.time() - t0 < TIMEOUT_S:
        for c, jid in jobs.items():
            if c in done:
                continue
            try:
                s = gs._http_json(f'{gs.BASE_URL}/api/t2i/status/{jid}')
            except Exception as e:
                print(f'[{c}] 查询失败: {e}', flush=True)
                continue
            status = s.get('status')
            if status in ('done', 'stopped'):
                urls = s.get('images') or []
                print(f'[{c}] {status}，{len(urls)} 张，下载中 …', flush=True)
                for i, u in enumerate(urls):
                    dest = os.path.join(RAW_DIR, f'car_rear_{c}_{i}.png')
                    try:
                        gs._download(gs._abs_url(u), dest)
                    except Exception as e:
                        print(f'[{c}] 第 {i} 张下载失败: {e}', flush=True)
                done.add(c)
                print(f'[{c}] ✓ 完成（累计 {int(time.time() - t0)}s）', flush=True)
            elif status == 'failed' or status == 'error':
                print(f'[{c}] ✗ 生成失败: {s.get("error")}', flush=True)
                done.add(c)
            else:
                print(f'[{c}] {status} {s.get("done", "?")}/9', flush=True)
        time.sleep(POLL_S)

    print(f'\n本批结果:')
    for c in colors:
        n = len([f for f in os.listdir(RAW_DIR) if f.startswith(f'car_rear_{c}_')])
        print(f'  {c}: {n} 张已下载')


if __name__ == '__main__':
    main()
