# 极速狂飙 · 第一视角网页赛车

基于 Python 零依赖静态服务器 + three.js 真 3D 渲染的第一视角赛车游戏。
FLUX.2 生成全部美术素材（车、纹理、装饰、标题），程序化绘制驾驶舱与仪表。

## 运行

```
python server.py            # 默认 http://localhost:8765
python server.py --port 9000
```

## 部署

- **零依赖**：任何有 Python 3.8+ 的服务器直接跑，无构建步骤：

```
git clone https://github.com/bluemage8/racecar && cd racecar && python server.py
```

- 监听 `0.0.0.0:8765`（局域网可访问），`--port` 换端口
- Windows 防火墙放行（管理员）：`New-NetFirewallRule -DisplayName racecar -Direction Inbound -Protocol TCP -LocalPort 8765 -Action Allow`
- Docker：`docker build -t racecar . && docker run -d -p 8765:8765 racecar`
- 排行榜数据持久化在 `leaderboard.json`（自动创建）；Docker 挂卷 `-v racecar-data:/app/leaderboard.json` 可保留
- 自适应画质：软件渲染/虚拟机自动关 MSAA 与草地纹理；硬件 GL 全开

## 玩法

- **视角**：第一视角（挡风玻璃 + 方向盘 + 仪表台），three.js 真 3D 透视相机。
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
| 渲染 | three.js 真 3D（透视相机 + 赛道网格 + 距离雾，`web/lib/` 自托管） |
| 物理 | lane 坐标街机模型：离心外甩、手刹甩尾、草地减速 |
| AI | 曲率前瞻限速 + 弯心走线 + 前车避让，难度系数 + 橡皮筋 |
| 音效 | WebAudio 程序化引擎声（双锯齿 + 滤波）、打滑噪声、碰撞 |
| 素材 | **全部 three.js 程序化生成**（装饰 InstancedMesh + 赛车顶点色模型 + 离屏快照），仅标题图是位图 |

## 目录结构

```
server.py              零依赖静态服务器 + 排行榜 API
web/index.html         页面骨架（5 屏 + HUD + 触屏按键 + 双层画布）
web/style.css          深色赛道主题
web/game.js            游戏主体（赛道几何/物理/AI/程序化 3D 素材/渲染/音频/HUD）
web/lib/three.min.js   three.js（自托管，离线可用）
assets/title.png       标题图（唯一位图素材）
tools/test_game_logic.js   node 逻辑测试 86 项（无浏览器）
tools/test_logic_browser.py 无 node 环境的浏览器版逻辑测试（读 test_game_logic.js 注入 Chromium）
tools/qa_assets.py         素材 QA（位图节已退役，title 检查保留）
tools/gen_*.py process_assets.py regen_*.py clean_rear_blob.py
                       退役的 FLUX 生成管线（历史保留，游戏已不依赖）
```

CHANGELOG.md           开发历史（需求/实现/实测证据）

## 赛道几何（真 3D）

```
mapWP 手绘闭合折线 → Catmull-Rom 闭环加密 → 拉普拉斯自适应开弯
    （最急弯 curve ≤ 7，与配方时代急弯同口径）→ 弧长均匀重采样
    → 缩放至配方段数 × SEG_LEN → 每段 curve = Δ朝向/DTHETA
```

- 各赛道**段数/总长与配方时代一致**（极速环道 496 段/99200 单位…），圈速可比；
- 弯度从**真实几何导出**（AI 限速/离心/走线全部吃真实曲率）；
- 小地图 = 几何投影（渲染形状与地图一致——伪 3D 时代二者不一致）。

## 3D 素材

```
赛车：Ferrari 458 GLB（three.js r128 官方示例素材，DRACO 压缩，CC-BY vicent091036）
    → GLTFLoader + DRACOLoader（web/lib/ 自托管，离线可用）
    → 加载时 LOD 烘焙：砍内饰 + 顶点聚类简化（35.9万 → 5.3万面/车）+ 材质桶合并（6 网格/车）
    → 远车切快照 billboard；软渲染环境关 MSAA + dpr 封顶
    → 车漆 MeshPhysicalMaterial（clearcoat）×6 色 + PMREM 程序化环境反射
    → 轮组随速滚动；file:// 打开失败时回退程序化拼装模型
装饰：基本体（Box/Cylinder/Icosahedron）+ 部件表 → mergeParts 单网格顶点色
    → InstancedMesh 实例化（每类 1 draw call，逐棵随机朝向/明暗）
选车卡片/后视镜：离屏 WebGL 渲染 front 3/4 视 + rear 正后方快照
```

- 真 3D 模型任意视角正确——后视镜/侧方/被超车全部真实，
  2D billboard 的"烘焙视角"问题（车头抬起/四轮不着地类）从根上消失；
- 光照：HemisphereLight + DirectionalLight，路面/天空仍是平涂 basic，风格统一；
- 碰撞反馈：火花/碎屑粒子 + 红色渐晕闪光 + 冲击力缩放抖动 + 分材质音效
  （车=金属闷响 / 树=枝叶沙沙），0.4s 冷却防连击，被撞 AI 有动量前推/让位/摆动。

## 实测记录

- `tools/test_game_logic.js` 96/96 通过（浏览器版 runner）：
  - 赛道：4 条几何赛道段数/总长与配方一致 / 小地图闭环 by construction / lastY=0
  - AI 试跑：6 车 × 4 赛道全部完赛无 NaN（极速环道代驾 59.0s，圈时 18.0/17.4/17.3）
  - 物理：极速 = maxSpeed、刹停、手刹侧移、离心外甩（动态找右弯段）、草地减速各专项
- E2E 14 项（Playwright）：GLB 真实加载探针、6 卡片快照、autopilot 驾驶、
  车尾朝向像素探针、树冠可见、二场次循环（场景重建无泄漏）、控制台 0 错误。
- 碰撞物理 10 项单测：追尾事件/动量传递/AI 摆动/冷却防重复/撞树骤降/弹出。

## 改动历史

开发过程中的需求、实现细节与实测证据见 [CHANGELOG.md](CHANGELOG.md)。
