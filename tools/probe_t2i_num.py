# -*- coding: utf-8 -*-
"""探测 t2i API 是否支持 num 参数（减少每任务张数）。"""
import os
import sys
import time

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
os.environ['SSLKEYLOGFILE'] = os.path.join(os.environ.get('TEMP', '/tmp'), 'sslkeys_regen.log')

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gen_scenery as gs

PROMPT = (
    'Straight rear view of a sleek red formula-style racing car, '
    'photographed directly from behind at low ground-level camera angle, '
    'the entire front of the car including front wheels completely hidden '
    'behind the bodywork and rear wing, only the rear of the car is visible, '
    'glossy painted bodywork, prominent large rear wing, glowing red '
    'taillights, wide racing slick rear tires touching the ground, isolated '
    'on a solid flat uniform cyan background, even studio lighting, '
    'absolutely no shadows, centered composition, video game sprite, '
    'photorealistic, ultra detailed, 8k quality'
)

for num in (3, 4):
    try:
        r = gs._http_json(f'{gs.BASE_URL}/api/t2i', {'prompt': PROMPT, 'num': num})
        jid = r.get('job_id')
        print(f'num={num}: job_id={jid}')
        time.sleep(6)
        s = gs._http_json(f'{gs.BASE_URL}/api/t2i/status/{jid}')
        print(f'  status={s.get("status")} total={s.get("total")} done={s.get("done")}')
        print(f'  原始: {str(s)[:200]}')
        break
    except Exception as e:
        print(f'num={num}: 提交失败: {e}')
