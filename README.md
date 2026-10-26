# 极速狂飙 · 第一视角网页赛车

基于 Python 零依赖静态服务器 + Canvas 2D 伪 3D 渲染的第一视角赛车游戏。
FLUX.2 生成全部美术素材（车、纹理、装饰、标题），程序化绘制驾驶舱与仪表。

## 运行

```
python server.py            # 默认 http://localhost:8765
python server.py --port 9000
```

## 玩法

- **视角**：第一视角（挡风玻璃 + 方向盘 + 仪表台），经典伪 3D 公路渲染。
- **目标**：3 圈完赛，冲击排行榜。
- **操作**：
  - `W/↑` 油门，`S/↓` 刹车/倒车，`A/D` 或 `←/→` 转向
  - `空格` 手刹（急弯甩尾），出弯松油门防外甩
  - `R` 回正车身，`P/Esc` 暂停，`M` 静音
  - 触屏设备：屏幕下方虚拟按键
- **难度**：简单/普通/困难（AI 极速系数 0.80/0.90/0.97 + 橡皮筋）。
- **6 辆车**（极速/加速/抓地三围互异）：红色「赤焰」、蓝色「苍穹」、黄色「惊雷」、
  绿色「翠影」、紫色「幻夜」、橙色「烈阳」。
- **4 条赛道**（全部平路，选车屏可选，各有小地图缩略图）：
  极速环道（496 段，S 弯+发夹综合）、海湾环道（486 段，高速环道长直道）、
  都市技术场（404 段，连续弯道技术赛）、海岸大街（438 段，入门宽敞好开）。
  排行榜按赛道分别记录（?track= 过滤）。

## 技术栈

| 层 | 实现 |
| --- | --- |
| 服务器 | `server.py` 标准库静态服务器 + JSON 排行榜（持久化 `leaderboard.json`） |
| 渲染 | Canvas 2D 段式伪 3D（OutRun 式透视投影 + 路边 billboard + 距离雾） |
| 物理 | lane 坐标街机模型：离心外甩、手刹甩尾、草地减速 |
| AI | 曲率前瞻限速 + 弯心走线 + 前车避让，难度系数 + 橡皮筋 |
| 音效 | WebAudio 程序化引擎声（双锯齿 + 滤波）、打滑噪声、碰撞 |
| 素材 | FLUX.2 文生图 → 青底抠图 → 尺寸归一（`tools/` 管线） |

## 目录结构

```
server.py              零依赖静态服务器 + 排行榜 API
web/index.html         页面骨架（5 屏 + HUD + 触屏按键）
web/style.css          深色赛道主题
web/game.js            游戏主体（赛道/物理/AI/渲染/音频/HUD，~1700 行）
assets/cars/           6 色 F1 赛车俯视图（选车界面用，512² 透明 PNG）
assets/fp/             第一视角素材：6 色车尾图 + 树/灌木/石头侧视图
assets/scenery/        俯视版装饰（备用）
assets/grass.png / asphalt.png / title.png
tools/gen_assets.py        ComfyUI 出图（车/纹理/标题）
tools/gen_scenery.py       8080 工作台出装饰素材（俯视版）
tools/gen_fp_assets.py     8080 工作台出第一视角素材（车尾/侧视装饰）
tools/process_assets.py    抠图（青底泛洪 + 分级 alpha + 去色）+ 尺寸归一
tools/qa_assets.py         程序化 QA（朝向/接缝/青残留/覆盖率/manifest）
tools/test_game_logic.js   node 逻辑测试 81 项（无浏览器）
tools/regen_rear_level.py  重生成平视车尾贴图（并行提交 + 分批）
tools/regen_batch.py       分批生成（2 任务/批，避服务端 30 分钟超时）
tools/clean_rear_blob.py   清车尾贴图底部烘焙光斑 + 重裁 bbox
tools/test_logic_browser.py 无 node 环境的浏览器版逻辑测试（读 test_game_logic.js 注入 Chromium）
```

CHANGELOG.md           开发历史（需求/实现/实测证据，12 节）

## 素材管线

```
提示词（青底无阴影）→ FLUX.2 (http://172.16.129.193:8080)
    → 9 张 1024² 候选 → 打分挑选（覆盖率 + 背景平坦度 + 抠图质检）
    → 青底抠图（边缘采样 + 泛洪 + 分级 alpha + 软边去色）
    → 缩放归一（车尾 512 / 装饰 256，保持纵横比）→ assets/fp/
```

- 抠图核心 `_key_out_rgba`：去色掩码覆盖到 alpha>0.05 的软边缘环，
  防止缩放重采样把软边青色像素推过不透明阈值（实测 rock_0 根因）。
- QA 全程序化：车头朝向用端宽几何判据（俯视版）、青残留 < 0.5%、
  纹理接缝用「对边差/图内差」比值 ≈1 判无缝、manifest 与渲染端对齐。

## 实测记录

- `tools/test_game_logic.js` 45/45 通过：
  - 赛道：482 段 / 总长 96400 / 小地图闭合残差 0%（手绘折线闭合 by construction）/ lastY=0（高度归零）
  - AI 试跑：6 车全部完赛，全程出界帧 0.0%，玩家代驾 54.9s（圈时 16.6/16.0/16.0）
  - 物理：极速 = maxSpeed、刹停 0.3s、手刹侧移、离心外甩、草地减速各专项
- 服务器冒烟：静态资源 / 排行榜 GET+POST / 非法输入 400 拒绝。
- 素材 QA：6 车尾（512×300-342，覆盖 0.58-0.74）+ 9 张侧视装饰（覆盖 0.57-0.82）
  + 纹理 + 标题全部通过（exit 0）。
- HTTP 冒烟：`/assets/fp/manifest.json`、`cars_rear/car_rear_red.png`、
  `scenery/tree_side_1.png` 等全部 200；排行榜 GET/POST、非法输入 400 拒绝。

## 改动历史

开发过程中的需求、实现细节与实测证据见 [CHANGELOG.md](CHANGELOG.md)。
