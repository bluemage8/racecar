# -*- coding: utf-8 -*-
"""把浏览器里烘焙好的车 LOD 几何导出成 assets/models/car-lod.js（base64 数据文件）。

运行时不再 fetch GLB/解码 DRACO——<script> 加载数据文件即可（file:// 也兼容）。
"""
import os
import sys

from playwright.sync_api import sync_playwright

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
os.environ['SSLKEYLOGFILE'] = os.path.join(os.environ.get('TEMP', '/tmp'), 'sslkeys_export.log')

BASE = 'http://127.0.0.1:8765'
OUT = r'C:\workspace\racecar\assets\models\car-lod.js'

EXPORT = r"""
() => {
  const b64 = (arr) => {
    const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return btoa(s);
  };
  const geo = (g) => {
    const o = {
      p: b64(g.attributes.position.array),
      n: b64(g.attributes.normal.array),
      i: b64(g.index.array),
    };
    if (g.attributes.color) o.c = b64(g.attributes.color.array);
    return o;
  };
  // _carLOD 是模块闭包变量——页面没有暴露。改从渲染器实例拿：不可行。
  // 直接重新烘焙：GLTFLoader 已在页面加载过 GLB？没有——loadAssets 是异步的且已执行。
  // 兜底：用页面全局 THREE + 重新加载 GLB 再烘焙（bakeCarLOD 是模块函数，不可直接调）。
  // → 由 Python 侧通过 add_script_tag 注入编译后的烘焙调用（见下）。
  return null;
}
"""

# game.js 的 bakeCarLOD/_carLOD 在模块闭包里——用注入方式在页面里重新执行整段烘焙逻辑。
# 更简单：直接在页面里重新 loadAssets 已把 _carLOD 建好，但没有全局句柄。
# 方案：注入一段脚本，重复 GLB 加载 + 内联烘焙（从 game.js 源码中提取 bakeCarLOD/decimateCluster
#       函数文本执行）。

def main():
    import re
    src = open(r'C:\workspace\racecar\game.js', encoding='utf-8').read()
    # 提取 decimateCluster + bakeCarLOD 函数源码（模块级函数，可直接 eval）
    m1 = re.search(r'function decimateCluster[\s\S]*?\n}\n', src)
    m2 = re.search(r'function bakeCarLOD[\s\S]*?\n}\n', src)
    assert m1 and m2, '提取烘焙函数失败'
    funcs = m1.group(0) + '\n' + m2.group(0)

    inject = "(async () => {\n" + funcs + r"""
  const loader = new THREE.GLTFLoader();
  const draco = new THREE.DRACOLoader();
  draco.setDecoderPath('lib/draco/');
  loader.setDRACOLoader(draco);
  const gltf = await loader.loadAsync('assets/models/ferrari.glb');
  const lod = bakeCarLOD(gltf.scene);
  const b64 = (arr) => {
    const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    }
    return btoa(s);
  };
  const geo = (g) => {
    const o = { p: b64(g.attributes.position.array), n: b64(g.attributes.normal.array), i: b64(g.index.array) };
    if (g.attributes.color) o.c = b64(g.attributes.color.array);
    if (g.userData.center) o.center = g.userData.center.toArray();
    return o;
  };
  return {
    paint: geo(lod.paintGeo),
    misc: geo(lod.miscGeo),
    wheels: lod.wheelGeos.map(geo),
  };
})()"""

    with sync_playwright() as pw:
        b = pw.chromium.launch()
        pg = b.new_page()
        pg.goto(f'{BASE}/', wait_until='load')
        pg.wait_for_timeout(800)
        # 页面运行时不再引 GLTF/DRACO 加载器——导出器自备（重烘焙用）
        pg.add_script_tag(path=r'C:\workspace\racecar\lib\GLTFLoader.js')
        pg.add_script_tag(path=r'C:\workspace\racecar\lib\DRACOLoader.js')
        pg.wait_for_timeout(300)
        data = pg.evaluate(inject)
        b.close()

    js = ('// 车 LOD 烘焙数据（由 tools/export_car_lod.py 从 ferrari.glb 生成，勿手改）\n'
          '// 格式：p/n/i/c = base64 的 Float32/Uint32 数组；wheels[].center = 轮轴心（原型空间）\n'
          'window.__CAR_LOD_DATA = ' + str(data).replace('True', 'true').replace('False', 'false').replace("'", '"') + ';\n')
    open(OUT, 'w', encoding='utf-8', newline='\n').write(js)
    print('导出完成:', OUT, os.path.getsize(OUT) // 1024, 'KB')


if __name__ == '__main__':
    main()
