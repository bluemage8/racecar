# 极速狂飙 · 第一视角网页赛车

**纯静态网页**（无后端/无构建/零依赖）+ three.js 真 3D 渲染的第一视角赛车游戏。
Ferrari 458 官方车模 + 程序化装饰/驾驶舱，GitHub Pages 可直接托管。

## 运行

▶ **在线直接玩**：<https://bluemage8.github.io/racecar/> （GitHub Pages，无需安装）

本地运行：

```
python -m http.server 8765     # 仓库根目录 → http://localhost:8765
```

**离线单机包**：[`racecar-standalone.zip`](racecar-standalone.zip)（2.26 MB，6 文件）——解压后双击 `index.html` 即玩。

任何静态服务器都行（nginx / `npx serve` / VS Code Live Server）。
直接双击 `index.html` 也能玩：file:// 下 3D 车模自动回退程序化拼装版，排行榜走 localStorage。

## 部署

- **GitHub Pages**：<https://bluemage8.github.io/racecar/> （master 分支根目录即站点）
- 任意静态托管：上传 `index.html` + `style.css` + `game.js` + `lib/` + `assets/` 即可
- Docker：`docker build -t racecar . && docker run -d -p 8080:80 racecar`（nginx:alpine）
- 排行榜：浏览器 localStorage 按赛道分别记录（静态站无共享后端，各设备独立）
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
  排行榜按赛道分别记录。

## 技术栈

| 层 | 实现 |
| --- | --- |
| 托管 | 纯静态（GitHub Pages / 任意静态服务器 / nginx Docker）；排行榜 localStorage |
| 渲染 | three.js 真 3D（透视相机 + 赛道网格 + 距离雾，`lib/` 自托管） |
| 物理 | lane 坐标街机模型：离心外甩、手刹甩尾、草地减速 |
| AI | 曲率前瞻限速 + 弯心走线 + 前车避让，难度系数 + 橡皮筋 |
| 音效 | WebAudio 程序化引擎声（双锯齿 + 滤波）、打滑噪声、碰撞 |
| 素材 | Ferrari 458 GLB（LOD 烘焙）+ three.js 程序化装饰/驾驶舱，仅标题图是位图 |

## 目录结构

```
index.html             页面骨架（5 屏 + HUD + 触屏按键 + 双层画布）
style.css              深色赛道主题
game.js                游戏主体（赛道几何/物理/AI/3D 素材/渲染/音频/HUD/排行榜）
lib/three.min.js       three.js + GLTF/DRACO 加载器（自托管，离线可用）
assets/                Ferrari GLB（DRACO）+ 标题图
tools/test_game_logic.js   node 逻辑测试 96 项（无浏览器）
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
