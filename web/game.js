/* game.js - 极速狂飙：第一视角三圈竞速网页赛车。
 *
 * 零依赖 Canvas 2D 实现，与 server.py（默认 8765）配合使用。渲染为经典伪 3D 场景（OutRun 风格）：段式赛道 + 透视投影 + 路边 billboard。
 * 结构（分节）：
 * 1. 常量与配置
 * 2. 数据/随机工具   3. 赛道 SegmentTrack（段式 + 弯道 + 坡度）
 * 4. 车辆（玩家 lane 物理 + AI 车） 5. AI 驾驶（限速 + 变道避让）
 * 6. 音效 AudioFX（WebAudio 程序化） 7. 输入（键盘 + 触屏）
 * 8. 素材加载（车尾/侧视装饰 + 程序化兜底）
 * 9. 伪 3D 渲染（天空/远山/路面/精灵/驾驶舱）+ 小地图
 * 10. 屏幕速度线
 * 11. 比赛控制 Race   12. HUD / 屏幕 / 排行榜
 * 13. 主循环与启动。
 *
 * 纯逻辑类（SegmentTrack/PlayerCar/AICar/Race）不触碰 DOM，文件导出给 node 测试。
 */
'use strict';

/* ══════════════════════════ 1. 常量与配置 ══════════════════════════ */

const TOTAL_LAPS = 3;          // 比赛圈数

// ─── 伪 3D 世界标定（所有距离/长度单位都是"世界单位"） ───
const SEG_LEN = 200;           // 每段沿路长度
const ROAD_WIDTH = 2200;       // 路面半宽（玩家 playerX=±1 即路缘）
const LANES = 3;               // 车道数（车道线绘制用）
const DRAW_DIST = 260;         // 每帧绘制段数（视距）
const FOG_DENSITY = 4.5;       // 距离雾密度（远处融入天色）
const CAMERA_HEIGHT = 1050;    // 相机离路面的高度
const FOV = 100;               // 视场角（度）
const CAMERA_DEPTH = 1 / Math.tan(((FOV / 2) * Math.PI) / 180); // 深度换算
const PLAYER_Z = CAMERA_HEIGHT * CAMERA_DEPTH; // 玩家画在相机前方此距离
const CENTRIFUGAL = 0.31;      // 弯道离心系数（把玩家推向弯外）
const DTHETA = (Math.PI * 2) / 820; // 每单位 curve 对应的朝向增量（遗留：小地图已改手绘，此常量不再使用）
// ─── 玩家车辆物理（lane 模型：沿路前进 + 横向偏移） ───
const MAX_SPEED = 12000;       // 直路极速（60 段/s，第一视角的速度感基准）
const ACCEL = 5200;            // 全油门加速度（带 (1-v/vmax) 渐进）
const BRAKE = 14000;           // 刹车减速度
const COAST_DECEL = 1800;      // 松油门滑行减速
const OFF_ROAD_DECEL = 9000;   // 出路面减速
const OFF_ROAD_LIMIT = 5500;   // 出路面后的速度上限（草地阻力）
const STEER_RATE = 2.2;        // 横向转向速率（×速度比例）
const CAR_WORLD_W = 1150;      // AI 车 billboard 世界宽（≈0.52 半路宽，供碰撞/避让参照）
// ?nosprites：诊断开关，隐藏全部精灵（树/AI 车）——定位渲染问题用。
// 必须在模块级声明：renderFrame（模块级函数）里引用，声明在 init() 内会
// ReferenceError（实测每帧 NOSPRITES is not defined 后精灵/驾驶舱/HUD 全停）。
const NOSPRITES = (typeof location !== 'undefined') && new URLSearchParams(location.search).has('nosprites');

// ─── 车型注册表：6 辆车各有极速/加速/抓地三项风格差异（沿用俯视版数值） ───
const CAR_DEFS = [
  { key: 'car_red',    name: '赤焰战神', color: '#e23b2e', maxMul: 1.00, accMul: 1.00, gripMul: 1.00 },
  { key: 'car_blue',   name: '苍穹之翼', color: '#2e7fe2', maxMul: 1.06, accMul: 0.92, gripMul: 0.96 },
  { key: 'car_yellow', name: '雷霆冲刺', color: '#f2c218', maxMul: 0.96, accMul: 1.10, gripMul: 1.00 },
  { key: 'car_green',  name: '翠影猎手', color: '#2eb85a', maxMul: 0.97, accMul: 0.97, gripMul: 1.10 },
  { key: 'car_purple', name: '暗夜幻影', color: '#9b5de2', maxMul: 1.03, accMul: 0.90, gripMul: 1.06 },
  { key: 'car_orange', name: '烈日滑胎', color: '#f67405', maxMul: 1.02, accMul: 1.06, gripMul: 0.90 },
];
const AI_NAMES = ['影刃', '夜莺', '狂牛', '疾风', '磐石'];

// ─── AI 弯道限速系数（经验标定：curve=4 时压到 0.64 极速） ───
const AI_CURVE_K = 0.09;
const AI_CURVE_MIN = 0.32;     // 急弯下限比例（发夹也不至于走走停停）

// ─── 赛道注册表（全部平路；builder 顺序执行） ───
// curve 正= 右弯；y 为该段终点高度增量（单位=段，×SEG_LEN 为世界增量；闭合要求
// 总和为 0）。全场压平（y 全 0）：陡坡在伪 3D 投影下有行高反转/坡顶高塔/
// 坡后悬空车等问题（见 README 历次记录），压平后 horizon 恒定，画面稳定。
// mapWP 为各赛道自带的小地图手绘闭合折线（逆时针，首尾不重复起点）——
// 伪 3D 的 curve 值不编码真实 2D 形状，闭合电路 map 必须手绘（见 README）。
const TRACKS = [
  {
    key: 'sprint_circuit', name: '极速环道', desc: 'S 弯 + 发夹 · 综合赛道',
    recipe: [
      { cmd: 'straight', len: 44, y: 0 },                        // 起点大直道（含发车格）
      { cmd: 'curve', enter: 16, hold: 26, leave: 16, curve: 3.5, y: 0 },    // T1 长右弯
      { cmd: 'straight', len: 16, y: 0 },
      { cmd: 'curve', enter: 12, hold: 16, leave: 12, curve: -5, y: 0 },     // 长左弯
      { cmd: 'straight', len: 40, y: 0 },                        // 长直道
      { cmd: 'curve', enter: 10, hold: 14, leave: 10, curve: 4.5, y: 0 },    // S 弯第一（右）
      { cmd: 'curve', enter: 10, hold: 14, leave: 10, curve: -4.5, y: 0 },   // S 弯第二（左）
      { cmd: 'curve', enter: 20, hold: 32, leave: 20, curve: 3, y: 0 },      // 长右弯
      { cmd: 'straight', len: 20, y: 0 },
      { cmd: 'straight', len: 20, y: 0 },
      { cmd: 'curve', enter: 10, hold: 10, leave: 10, curve: -7, y: 0 },     // 发夹左弯（全场最慢点）
      { cmd: 'curve', enter: 16, hold: 20, leave: 16, curve: 4, y: 0 },      // 回场右弯
      { cmd: 'straight', len: 36, y: 0 },                        // 终点直道
    ],
    mapWP: [
      [140, 540],   // 发车格（起点）
      [373, 540],   // 底部大直道
      [500, 522], [575, 462],   // T1 弯道（右侧上行）
      [592, 370], [594, 285],   // 右侧直道
      [600, 205], [562, 148], [478, 135],   // T2 右上行
      [340, 138],   // 顶部直道（西行）
      [250, 152],   // 左上弯
      [198, 210], [238, 268], [188, 330],   // S 织回
      [152, 395], [125, 455], [95, 505], [78, 545],   // 左侧下行 + 发夹 U 弯
    ],
  },
  {
    key: 'bay_oval', name: '海湾环道', desc: '高速环道 · 长直道全油门',
    recipe: [
      { cmd: 'straight', len: 60, y: 0 },                        // 起点大直道
      { cmd: 'curve', enter: 20, hold: 30, leave: 20, curve: 2.4, y: 0 },    // T1 缓右
      { cmd: 'straight', len: 50, y: 0 },
      { cmd: 'curve', enter: 20, hold: 30, leave: 20, curve: -2.6, y: 0 },   // T2 缓左
      { cmd: 'straight', len: 56, y: 0 },
      { cmd: 'curve', enter: 14, hold: 20, leave: 14, curve: 3, y: 0 },      // T3 右
      { cmd: 'straight', len: 40, y: 0 },
      { cmd: 'curve', enter: 14, hold: 20, leave: 14, curve: -3, y: 0 },     // T4 左
      { cmd: 'straight', len: 44, y: 0 },                        // 终点直道
    ],
    mapWP: [
      [140, 540],   // 发车格
      [420, 540],   // 底部大直道
      [540, 512], [595, 450],   // T1 右上行
      [608, 350], [595, 250],   // 右侧直道
      [545, 192], [420, 172],   // T2 左上弯
      [250, 172],   // 顶部直道（西行）
      [150, 192], [100, 250],   // 左上弯
      [90, 350], [100, 450],    // 左侧下行回起点
    ],
  },
  {
    key: 'city_technical', name: '都市技术场', desc: '连续弯道 · 考验走线',
    recipe: [
      { cmd: 'straight', len: 36, y: 0 },                        // 起点直道
      { cmd: 'curve', enter: 10, hold: 14, leave: 10, curve: 4, y: 0 },      // T1 右
      { cmd: 'straight', len: 12, y: 0 },
      { cmd: 'curve', enter: 10, hold: 12, leave: 10, curve: -5, y: 0 },     // T2 左
      { cmd: 'straight', len: 14, y: 0 },
      { cmd: 'curve', enter: 8, hold: 10, leave: 8, curve: 5, y: 0 },        // T3 急右
      { cmd: 'curve', enter: 8, hold: 10, leave: 8, curve: -5, y: 0 },       // T4 急左（S）
      { cmd: 'straight', len: 20, y: 0 },
      { cmd: 'curve', enter: 12, hold: 16, leave: 12, curve: -6.5, y: 0 },   // T5 发夹左
      { cmd: 'straight', len: 16, y: 0 },
      { cmd: 'curve', enter: 12, hold: 16, leave: 12, curve: 4.5, y: 0 },    // T6 右
      { cmd: 'straight', len: 14, y: 0 },
      { cmd: 'curve', enter: 10, hold: 12, leave: 10, curve: -4, y: 0 },     // T7 左
      { cmd: 'curve', enter: 10, hold: 12, leave: 10, curve: 4, y: 0 },      // T8 右（S）
      { cmd: 'straight', len: 30, y: 0 },                        // 终点直道
    ],
    mapWP: [
      [140, 520],   // 发车格
      [340, 525],   // 起点直道（东行）
      [490, 505], [575, 430],   // T1 右上行
      [585, 330], [560, 240],   // 右侧上行
      [490, 190], [400, 178],   // 顶部西行
      [330, 198], [290, 245],   // 顶部凹进（技术段）
      [305, 300], [262, 352],   // S 织回
      [200, 392], [128, 462],   // 左侧下行回起点
    ],
  },
  {
    key: 'coast_street', name: '海岸大街', desc: '入门赛道 · 宽敞好开',
    recipe: [
      { cmd: 'straight', len: 70, y: 0 },                        // 起点大直道
      { cmd: 'curve', enter: 18, hold: 26, leave: 18, curve: 2.8, y: 0 },    // T1 缓右
      { cmd: 'straight', len: 46, y: 0 },
      { cmd: 'curve', enter: 14, hold: 18, leave: 14, curve: -4.2, y: 0 },   // T2 左
      { cmd: 'straight', len: 30, y: 0 },
      { cmd: 'curve', enter: 14, hold: 18, leave: 14, curve: -4.2, y: 0 },   // T3 左
      { cmd: 'straight', len: 46, y: 0 },
      { cmd: 'curve', enter: 18, hold: 26, leave: 18, curve: 2.8, y: 0 },    // T4 缓右
      { cmd: 'straight', len: 30, y: 0 },                        // 终点直道
    ],
    mapWP: [
      [150, 540],   // 发车格
      [450, 540],   // 底边大直道
      [560, 498], [592, 415],   // T1 右上行
      [555, 325], [470, 258],   // T2 斜边
      [370, 218], [270, 198],   // 顶部斜边（西北行）
      [175, 228], [105, 308],   // T3 左下
      [88, 408], [108, 492],    // 左下弯回起点
    ],
  },
];
// 兼容别名：逻辑测试与旧引用用（= 第一条赛道配方）
const ROAD_RECIPE = TRACKS[0].recipe;
// 当前选中的赛道（模块层：showLeaderboard/postLeaderboard 也要读）
let selectedTrack = 0;

/* ══════════════════════════ 2. 数据/随机工具 ══════════════════════════ */

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function lerp(a, b, t) { return a + (b - a) * t; }

/** 距离雾：能见度随距离指数衰减。*/
function fogF(dist01) { return 1 / Math.exp(dist01 * dist01 * FOG_DENSITY); }

/** 确定性随机（mulberry32）：装饰摆放等需要每次一致的场合。*/
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 时间 m:ss.cc 显示格式。*/
function fmtTime(t) {
  if (t == null || !isFinite(t)) return '--:--.--';
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const c = Math.floor((t * 100) % 100);
  return m + ':' + String(s).padStart(2, '0') + '.' + String(c).padStart(2, '0');
}

/* ══════════════════════════ 3. 赛道（段式伪 3D） ══════════════════════════ */

/**
 * 单段赛道：p1/p2 为近/远端节点（world.z 已含高度 y），
 * curve 为本段弯度（渲染时累积出 x 偏移），sprites 为路边装饰。 */
function easeIn(a, b, p) { return a + (b - a) * Math.pow(p, 2); }
function easeOut(a, b, p) { return a + (b - a) * (1 - Math.pow(1 - p, 2)); }
function easeInOut(a, b, p) { return a + (b - a) * (-Math.cos(p * Math.PI) / 2 + 0.5); }

class SegmentTrack {
  constructor(recipe, mapWP) {
    this.mapWP = mapWP || TRACKS[0].mapWP;   // 缺省用第一条赛道的（兼容旧调用/测试）
    this.segments = [];
    this.lastY = 0;
    for (const r of recipe) {
      if (r.cmd === 'straight') this.addRoad(r.len, 0, 0, 0, r.y);   // 直道恰好 len 段：curve=0，y 渐变过渡
      else this.addRoad(r.enter, r.hold, r.leave, r.curve, r.y);
    }
    this.n = this.segments.length;
    this.length = this.n * SEG_LEN;
    // 高度校平：若配方 y 不归零，末尾斜坡拉回 0（保险，正常配方已闭合）
    if (Math.abs(this.lastY) > 1) {
      const fix = Math.ceil(Math.abs(this.lastY) / 8);
      this.addRoad(fix, fix, fix, 0, -this.lastY);
      this.n = this.segments.length;
      this.length = this.n * SEG_LEN;
    }
    this.buildMap2D();       // 小地图用 2D 平面坐标（手绘闭合电路）
  }

  /** 加一段路：enter/hold/leave 三相（渐入弯-保持-渐出弯），curve 为全段峰值，y 为高度增量。*/
  addRoad(enter, hold, leave, curve, y) {
    const startY = this.lastY;
    const endY = startY + y * SEG_LEN;
    const total = enter + hold + leave;
    for (let i = 0; i < enter; i++) {
      this._addSeg(easeIn(0, curve, i / enter), easeInOut(startY, endY, i / total));
    }
    for (let i = 0; i < hold; i++) {
      this._addSeg(curve, easeInOut(startY, endY, (enter + i) / total));
    }
    for (let i = 0; i < leave; i++) {
      this._addSeg(easeInOut(curve, 0, i / leave), easeInOut(startY, endY, (enter + hold + i) / total));
    }
    this.lastY = endY;
  }

  _addSeg(curve, y) {
    const n = this.segments.length;
    this.segments.push({
      index: n,
      curve,
      p1: { world: { x: 0, y: this.lastY, z: n * SEG_LEN }, camera: {}, screen: {} },
      p2: { world: { x: 0, y, z: (n + 1) * SEG_LEN }, camera: {}, screen: {} },
      sprites: [],
      cars: [],
      clip: 0,
      looped: false,
      fog: 1,
      // 小地图 2D 坐标（buildMap2D 填充）
      mapX: 0, mapY: 0,
    });
    // p2.world.y 存的是下一节点高度——渲染两遍各取 p1/p2
    this.segments[n].p2.world.y = y;
  }

  /** 小地图 2D 形状：手绘闭合电路折线。伪 3D 的 curve 值只编码屏幕空间弯曲（Σ≈217 单位≈95°朝向），不编码真
   * 2D 形状——实测按 curve 积分出的是马蹄形，λ 扫描也救不回来（配方各段
   * 转弯分布 ±203/-200/±153... 在任何 λ 下都出不了合理闭环）。因此手绘
   * 布局（与配方各段里程比例近似匹配），Catmull-Rom 闭环样条平滑，
   * 按弧长均匀重采样到每段，闭合 by construction。*/
  buildMap2D() {
    // 各赛道自带手绘闭合折线（this.mapWP，逆时针，首尾不重复起点），
    // Catmull-Rom 闭环样条平滑后按弧长均匀重采样到每段，闭合 by construction
    const WP = this.mapWP;
    const m = WP.length;
    // Catmull-Rom 闭环样条：每段加密采样 K 点
    const K = 24;
    const cr = (a, b, c, d, t) => {
      const t2 = t * t, t3 = t2 * t;
      return 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
    };
    const dense = [];
    for (let i = 0; i < m; i++) {
      const p0 = WP[(i - 1 + m) % m], p1 = WP[i], p2 = WP[(i + 1) % m], p3 = WP[(i + 2) % m];
      for (let k = 0; k < K; k++) {
        const t = k / K;
        dense.push([cr(p0[0], p1[0], p2[0], p3[0], t), cr(p0[1], p1[1], p2[1], p3[1], t)]);
      }
    }
    // 累计弧长（首尾相接）
    const dn = dense.length;
    const cum = new Float64Array(dn + 1);
    for (let i = 0; i < dn; i++) {
      const a = dense[i], b = dense[(i + 1) % dn];
      cum[i + 1] = cum[i] + Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    const total = cum[dn];
    // 按弧长均匀重采样到 track.n 点（j 单调推进，O(n)）
    let j = 0;
    for (let i = 0; i < this.n; i++) {
      const target = (i / this.n) * total;
      while (j < dn - 1 && cum[j + 1] < target) j++;
      const segLen = (cum[j + 1] - cum[j]) || 1;
      const f = (target - cum[j]) / segLen;
      const a = dense[j], b = dense[(j + 1) % dn];
      this.segments[i].mapX = a[0] + (b[0] - a[0]) * f;
      this.segments[i].mapY = a[1] + (b[1] - a[1]) * f;
    }
    this.closeGap = 0;   // 闭合 by construction（手绘折线首尾相接）
  }

  findSegment(z) {
    return this.segments[Math.floor(((z % this.length) + this.length) / SEG_LEN) % this.n];
  }

  /** 前方 lookAhead 段内的最大 |curve|（AI 刹车点预判）。*/
  maxCurvAhead(z, lookAhead) {
    const i0 = this.findSegment(z).index;
    let m = 0;
    for (let k = 0; k <= lookAhead; k++) {
      m = Math.max(m, Math.abs(this.segments[(i0 + k) % this.n].curve));
    }
    return m;
  }
}

/* ══════════════════════════ 4. 车辆 ══════════════════════════ */

/**
 * 玩家车：第一视角，
 * lane 物理：
 * position 沿路位置（0..length 环绕），playerX 横向偏移（1 = 路缘），
 * total 总里程（圈数 = floor((startPos + total) / length)）。 */
class PlayerCar {
  constructor(def, isPlayer) {
    this.def = def;
    this.isPlayer = !!isPlayer;
    this.name = '玩家';
    this.position = 0;         // 沿路位置（渲染环绕）
    this.total = 0;            // 总里程（圈数判定，单调递增）
    this.playerX = 0;          // 横向偏移（路半宽为单位）
    this.speed = 0;
    this.lap = 0;              // 已完成圈数（发车跨线 +1）
    this.lapStart = 0;
    this.lapTimes = [];
    this.bestLap = null;
    this.finished = false;
    this.finishTime = null;
    this.onGrass = false;
    this.steerVis = 0;         // 方向盘视觉平滑
    this.offRoadShake = 0;
  }

  /** 发车摆放：距起点退 backSeg 段，横向 laneX。*/
  placeGrid(track, backSeg, laneX) {
    this.position = ((track.length - backSeg * SEG_LEN) % track.length + track.length) % track.length;
    this.playerX = laneX;
    this.total = 0;
    this.speed = 0;
    this.lap = -1;             // 发车格不算圈：首过线起 lap 0，lap N = 完整跑 N 圈
    // 绝对里程锚点：圈数 = floor(absZ/L) - _lap0 - 1，跨线自动 +1 且起步不误触
    this._absStart = this.position;
    this._lap0 = Math.floor(this.position / track.length);
    this._gridBack = backSeg;
  }

  /** 绝对总里程（与 AICar.z 同语义，AI 避让/名次统一用它比距离）。*/
  absZ() { return this._absStart + this.total; }

  update(dt, input, track) {
    const seg = track.findSegment(this.position + PLAYER_Z);
    const maxS = MAX_SPEED * this.def.maxMul;
    const spd01 = this.speed / maxS;

    // 沿路前进（total 单调供圈数判定；碰撞回弹可能使 position 为负，取模需防御）
    this.position = (((this.position + this.speed * dt) % track.length) + track.length) % track.length;
    this.total += this.speed * dt;

    // 转向：转向速率 × 速度比例（手刹增强 1.55× 并附减速）
    const hb = input.handbrake ? 1 : 0;
    const dx = dt * STEER_RATE * (0.25 + 0.75 * spd01) * Math.sqrt(this.def.gripMul) * (hb ? 1.55 : 1);
    this.playerX += input.steer * dx;
    // 离心力：弯中速度比例越高推得越狠；抓地好的车抵抗更强
    this.playerX -= dx * spd01 * seg.curve * CENTRIFUGAL / Math.sqrt(this.def.gripMul);
    this.steerVis = lerp(this.steerVis, input.steer, Math.min(1, 12 * dt));

    // 纵向
    if (input.throttle > 0) {
      this.speed += ACCEL * this.def.accMul * Math.max(0, 1 - this.speed / maxS) * dt;
    } else if (input.brake > 0) {
      this.speed -= BRAKE * dt;
    } else {
      this.speed -= COAST_DECEL * dt;
    }
    if (hb) this.speed -= this.speed * 0.55 * dt;   // 急转附带减速（漂移感）

    // 出路面：减速 + 抖动（草地）
    this.onGrass = Math.abs(this.playerX) > 1;
    if (this.onGrass) {
      if (this.speed > OFF_ROAD_LIMIT) this.speed -= OFF_ROAD_DECEL * dt;
      this.offRoadShake = 1;
    } else this.offRoadShake *= Math.exp(-8 * dt);

    this.playerX = clamp(this.playerX, -2.8, 2.8);
    this.speed = clamp(this.speed, 0, maxS);
  }
}

/**
 * AI 车：沿路以目标速度跑，横向变道避让（不与玩家共用物理）。AI 没有离心失控，否则比赛会失控。 */
class AICar {
  constructor(def, name) {
    this.def = def;
    this.name = name;
    this.z = 0;                // 沿路绝对总里程（单调）
    this.offset = 0;           // 横向偏移（路半宽单位）
    this.speed = 0;
    this.aiBase = 1;
    this.lap = 0;
    this.lapStart = 0;
    this.lapTimes = [];
    this.bestLap = null;
    this.finished = false;
    this.finishTime = null;
    this.isPlayer = false;
  }

  position(track) { return this.z % track.length; }
}

/* ══════════════════════════ 5. AI 驾驶 ══════════════════════════ */

/** 统一绝对里程（玩家 PlayerCar 与 AICar 都有）。*/
function absZOf(c) { return c.absZ ? c.absZ() : c.z; }

/**
 * AI 输入计算：目标速度（弯道限速 + 难度系数）、变道避让 + 走线。
 * 玩家代驾（测试）同样用本函数驱动 PlayerCar。
 */
function computeAI(car, track, others, speedFactor, isLaneCar) {
  // 前瞻 24 段内的最大弯度 → 经验限速曲线
  const curveAhead = track.maxCurvAhead(absZOf(car), 24);
  let vTarget = MAX_SPEED * car.def.maxMul * speedFactor;
  vTarget *= clamp(1 - curveAhead * AI_CURVE_K, AI_CURVE_MIN, 1);

  // 走线：弯道切内侧（curve 正=右弯，内侧 offset 为正），直道回中
  const seg = track.findSegment(absZOf(car));
  let offsetTarget = clamp(seg.curve * 0.14, -0.55, 0.55);

  // 前方障碍（玩家或其他 AI）：限速 + 让线
  const myZ = absZOf(car);
  const myOff = car.z != null ? car.offset : car.playerX;
  for (const o of others) {
    if (o === car) continue;
    let dz = absZOf(o) - myZ;
    // 环形赛道：取前方最近距离
    if (dz < -track.length / 2) dz += track.length;
    if (dz > track.length / 2) dz -= track.length;
    if (dz > 0 && dz < 1400) {
      const oOff = o.z != null ? o.offset : o.playerX;
      if (Math.abs(oOff - myOff) < 0.52) {
        vTarget = Math.min(vTarget, (o.speed || 0) * 0.92);
        // 让到障碍另一侧走线（障碍序号奇偶定侧，避免高频抖动；沿用俯视版经验）
        const side = (others.indexOf(o) % 2) ? 1 : -1;
        offsetTarget = clamp(oOff + side * 0.85, -0.8, 0.8);
      }
    }
  }
  return { vTarget, offsetTarget };
}

/** AI 车/玩家代驾共用的推进（lane 车直接朝目标收敛，不吃 input 结构）。*/
function driveLaneCar(car, track, others, speedFactor, dt) {
  const { vTarget, offsetTarget } = computeAI(car, track, others, speedFactor, true);
  const acc = ACCEL * car.def.accMul;
  const brk = BRAKE;
  if (car.speed < vTarget) car.speed = Math.min(vTarget, car.speed + acc * dt);
  else car.speed = Math.max(vTarget, car.speed - brk * 0.8 * dt);
  car.offset += clamp(offsetTarget - car.offset, -1.1 * dt, 1.1 * dt);
  car.z += car.speed * dt;
}

/* ══════════════════════════ 6. 音效（WebAudio 程序化） ══════════════════════════ */

class AudioFX {
  constructor() { this.ctx = null; this.muted = false; this.engine = null; this.skidGain = null; }

  /** 惰性创建（浏览器要求用户手势后才能出声）。*/
  ensure() {
    if (this.ctx || this.muted) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.85;
      this.master.connect(this.ctx.destination);

      // 引擎：双锯齿 + 低通，音调随速度
      const o1 = this.ctx.createOscillator(), o2 = this.ctx.createOscillator();
      o1.type = 'sawtooth'; o2.type = 'sawtooth'; o2.detune.value = 9;
      const lp = this.ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 700;
      const g = this.ctx.createGain(); g.gain.value = 0;
      o1.connect(lp); o2.connect(lp); lp.connect(g); g.connect(this.master);
      o1.start(); o2.start();
      this.engine = { o1, o2, lp, g };

      // 打滑/草地噪声：循环白噪声 + 带通
      const len = this.ctx.sampleRate * 1.5;
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      const src = this.ctx.createBufferSource(); src.buffer = buf; src.loop = true;
      const bp = this.ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 900; bp.Q.value = 0.8;
      const sg = this.ctx.createGain(); sg.gain.value = 0;
      src.connect(bp); bp.connect(sg); sg.connect(this.master);
      src.start();
      this.skidGain = sg; this.skidBp = bp;
    } catch (e) { /* 有意 fail-open：音频失败不影响游戏 */ }
  }

  resume() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); }

  setMuted(m) {
    this.muted = m;
    if (this.master) this.master.gain.value = m ? 0 : 0.85;
  }

  /** 每帧更新引擎与打滑声。speed01/throttle01/slip01/grass01 ∈
[0,1]。*/
  update(speed01, throttle01, slip01, grass01) {
    if (!this.engine) return;
    const t = this.ctx.currentTime;
    const f = 58 + 185 * speed01 + 14 * throttle01;
    this.engine.o1.frequency.setTargetAtTime(f, t, 0.05);
    this.engine.o2.frequency.setTargetAtTime(f * 1.5, t, 0.05);
    this.engine.lp.frequency.setTargetAtTime(420 + 1500 * speed01, t, 0.08);
    this.engine.g.gain.setTargetAtTime(0.028 + 0.075 * Math.max(throttle01, speed01 * 0.55), t, 0.08);
    this.skidGain.gain.setTargetAtTime(Math.max(slip01, grass01 * 0.6) * 0.16, t, 0.06);
    this.skidBp.frequency.setTargetAtTime(grass01 > 0.5 ? 420 : 950, t, 0.1);
  }

  /** 短提示音（倒计时/界面）。*/
  beep(freq, dur, vol) {
    if (!this.ctx || this.muted) return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.type = 'square'; o.frequency.value = freq;
    g.gain.setValueAtTime(vol || 0.14, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g); g.connect(this.master);
    o.start(t); o.stop(t + dur + 0.02);
  }

  /** 碰撞闷响。*/
  thud(intensity) {
    if (!this.ctx || this.muted) return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.type = 'sine'; o.frequency.setValueAtTime(120, t);
    o.frequency.exponentialRampToValueAtTime(46, t + 0.14);
    g.gain.setValueAtTime(Math.min(0.5, 0.12 + intensity * 0.3), t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    o.connect(g); g.connect(this.master);
    o.start(t); o.stop(t + 0.2);
  }

  /** 完成一圈的双音提示。*/
  lapDing() { this.beep(880, 0.1, 0.12); setTimeout(() => this.beep(1318, 0.16, 0.12), 110); }
}

/* ══════════════════════════ 7. 输入 ══════════════════════════ */

class Input {
  constructor() {
    this.keys = {};
    this.touch = { left: 0, right: 0, gas: 0, brake: 0 };
    this.handlers = {};
  }
  onKeyDown(e) {
    // 表单控件内不拦截（否则昵称打不了空格/字母触发快捷键）
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(e.key)) e.preventDefault();
    this.keys[e.key.toLowerCase()] = 1;
    if (this.handlers[e.key.toLowerCase()]) this.handlers[e.key.toLowerCase()]();
  }
  onKeyUp(e) { this.keys[e.key.toLowerCase()] = 0; }
  /** 当前操控快照。*/
  snapshot() {
    const k = this.keys;
    const steer = (k['arrowleft'] || k['a'] || this.touch.left ? -1 : 0)
      + (k['arrowright'] || k['d'] || this.touch.right ? 1 : 0);
    return {
      throttle: (k['arrowup'] || k['w'] || this.touch.gas) ? 1 : 0,
      brake: (k['arrowdown'] || k['s'] || this.touch.brake) ? 1 : 0,
      steer,
      handbrake: k[' '] ? 1 : 0,
    };
  }
}

/* ══════════════════════════ 8. 素材加载 ══════════════════════════ */

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);   // 有意 fail-open：缺素材不阻塞游戏
    img.src = src;
  });
}

/** 程序化兜底：车尾视图（素材缺失时画到离屏 canvas 充当 billboard）。*/
function proceduralRear(def) {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  // 车身梯形（近大远小）
  g.fillStyle = def.color;
  g.beginPath();
  g.moveTo(28, 210); g.lineTo(58, 78); g.lineTo(198, 78); g.lineTo(228, 210);
  g.closePath(); g.fill();
  // 座舱
  g.fillStyle = '#1b2026';
  g.beginPath();
  g.moveTo(74, 96); g.lineTo(94, 54); g.lineTo(162, 54); g.lineTo(182, 96);
  g.closePath(); g.fill();
  // 尾翼
  g.fillStyle = '#22272e';
  g.fillRect(40, 30, 176, 16);
  g.fillRect(70, 44, 14, 36); g.fillRect(172, 44, 14, 36);
  // 后轮
  g.fillStyle = '#15181c';
  g.fillRect(18, 176, 44, 52); g.fillRect(194, 176, 44, 52);
  // 尾灯
  g.fillStyle = '#ff2a1e';
  g.fillRect(64, 128, 26, 14); g.fillRect(166, 128, 26, 14);
  return c;
}

/** 程序化兜底：侧视装饰（树/灌木/石头）。*/
function proceduralScenerySide(type) {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const g = c.getContext('2d');
  const rnd = mulberry32(type.length * 7919 + 33);
  if (type === 'tree') {
    g.fillStyle = '#6b4a2a';
    g.fillRect(118, 150, 20, 100);
    for (let i = 0; i < 30; i++) {
      const a = rnd() * Math.PI * 2, r = rnd() * 62;
      g.fillStyle = `rgb(${26 + rnd() * 26 | 0},${88 + rnd() * 54 | 0},${32 + rnd() * 20 | 0})`;
      g.beginPath();
      g.arc(128 + Math.cos(a) * r * 0.95, 108 + Math.sin(a) * r * 0.75, 22 + rnd() * 20, 0, Math.PI * 2);
      g.fill();
    }
  } else if (type === 'rock') {
    g.fillStyle = '#8d949c';
    g.beginPath();
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2, r = 70 + rnd() * 26;
      const x = 128 + Math.cos(a) * r, y = 168 + Math.sin(a) * r * 0.5;
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.closePath(); g.fill();
    g.fillStyle = 'rgba(60,110,50,0.45)';
    g.beginPath(); g.arc(108, 150, 36, 0, Math.PI * 2); g.fill();
  } else {
    for (let i = 0; i < 14; i++) {
      const a = rnd() * Math.PI * 2, r = rnd() * 46;
      g.fillStyle = `rgb(${34 + rnd() * 22 | 0},${104 + rnd() * 40 | 0},${44 + rnd() * 18 | 0})`;
      g.beginPath();
      g.arc(128 + Math.cos(a) * r, 190 + Math.sin(a) * r * 0.4, 20 + rnd() * 14, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = '#e2c94d';
    for (let i = 0; i < 7; i++) {
      g.beginPath(); g.arc(100 + rnd() * 90, 175 + rnd() * 30, 5, 0, Math.PI * 2); g.fill();
    }
  }
  return c;
}

/**
 * 加载第一视角素材：
 * - 选车界面继续用俯视图 /assets/cars/*.png
 * - 比赛 AI 车用车尾视图 /assets/fp/cars_rear/<key>.png（manifest 优先，缺失程序化兜底）
 * - 路边装饰用侧视图 /assets/fp/scenery/*.png
 */
async function loadAssets() {
  const cars = {};   // 选车界面（俯视）
  const carImgs = await Promise.all(CAR_DEFS.map(d => loadImage(`/assets/cars/${d.key}.png`)));
  CAR_DEFS.forEach((d, i) => { cars[d.key] = carImgs[i]; });

  const title = await loadImage('/assets/title.png');

  let rear = {};
  let scenery = { tree: [], bush: [], rock: [] };
  try {
    const r = await fetch('/assets/fp/manifest.json');
    if (r.ok) {
      const m = await r.json();
      for (const item of (m.cars || [])) {
        const img = await loadImage('/assets/fp/cars_rear/' + item.file);
        if (img) rear[item.key] = img;
      }
      for (const item of (m.scenery || [])) {
        const img = await loadImage('/assets/fp/scenery/' + item.file);
        if (img) scenery[item.type].push(img);
      }
    }
  } catch (e) { /* 有意 fail-open：本地 file:// 打开时 fetch 失败 */ }
  for (const d of CAR_DEFS) {
    if (!rear[d.key]) rear[d.key] = proceduralRear(d);
  }
  for (const t of ['tree', 'bush', 'rock']) {
    if (scenery[t].length === 0) scenery[t].push(proceduralScenerySide(t));
  }
  return { cars, rear, title, scenery };
}

/* ══════════════════════════ 9. 伪 3D 渲染 ══════════════════════════ */

/** 世界坐标 → 屏幕坐标（透视投影，结果写入 p.camera / p.screen）。*/
function project(p, camX, camY, camZ, width, height) {
  p.camera.x = (p.world.x || 0) - camX;
  p.camera.y = (p.world.y || 0) - camY;
  p.camera.z = (p.world.z || 0) - camZ;
  p.screen.scale = CAMERA_DEPTH / p.camera.z;
  p.screen.x = Math.round(width / 2 + p.screen.scale * p.camera.x * width / 2);
  p.screen.y = Math.round(height / 2 - p.screen.scale * p.camera.y * height / 2);
  p.screen.w = Math.round(p.screen.scale * ROAD_WIDTH * width / 2);
}

/** 装饰摆放（确定性种子）：沿段两侧，弯道外侧加密形成"树墙"引导视线。*/
function placeScenery(track) {
  const rnd = mulberry32(20261021);
  const types = ['tree', 'bush', 'rock'];
  const typeWeights = [0.55, 0.25, 0.20];
  const sizes = { tree: [1500, 2600], bush: [850, 1350], rock: [750, 1250] };
  for (const seg of track.segments) {
    // 常规散布：每段 40% 概率放一棵，offset 路外随机远近
    if (rnd() < 0.40) {
      const roll = rnd();
      let acc = 0, type = 'tree';
      for (let i = 0; i < 3; i++) { acc += typeWeights[i]; if (roll < acc) { type = types[i]; break; } }
      const side = rnd() < 0.5 ? -1 : 1;
      const off = side * (1.7 + rnd() * 2.6);
      const [s0, s1] = sizes[type];
      seg.sprites.push({ type, offset: off, size: s0 + rnd() * (s1 - s0) });
    }
    // 弯道外侧加密：|curve|>2 的段在外侧近处放引导树/石
    if (Math.abs(seg.curve) > 2 && rnd() < 0.7) {
      const type = rnd() < 0.7 ? 'tree' : 'rock';
      const side = seg.curve > 0 ? -1 : 1;   // 右弯外侧在左
      const [s0, s1] = sizes[type];
      seg.sprites.push({ type, offset: side * (1.55 + rnd() * 0.7), size: s0 + rnd() * (s1 - s0) });
    }
    // 远景大树带：低概率、放更远（拉开纵深层级）
    if (rnd() < 0.12) {
      const side = rnd() < 0.5 ? -1 : 1;
      seg.sprites.push({ type: 'tree', offset: side * (3.8 + rnd() * 1.8), size: 2400 + rnd() * 1400 });
    }
  }
  return track;
}

/** 每帧天空 + 远山（含太阳，随视差平移）。*/
function renderSky(ctx, VW, VH, horizonY, skyShift) {
  // 天空渐变（地平线暖，天顶深）
  const sky = ctx.createLinearGradient(0, 0, 0, horizonY);
  sky.addColorStop(0, '#0e1a33');
  sky.addColorStop(0.6, '#27446e');
  sky.addColorStop(1, '#c98a4b');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, VW, horizonY + 1);

  // 太阳（低垂大光晕，黄昏竞速氛围）
  const sunX = ((VW * 0.62 - skyShift * 0.25) % (VW * 2) + VW * 2) % (VW * 2) - VW * 0.5;
  const sunY = horizonY - VH * 0.12;
  const sunR = VH * 0.075;
  const glow = ctx.createRadialGradient(sunX, sunY, sunR * 0.2, sunX, sunY, sunR * 4);
  glow.addColorStop(0, 'rgba(255,190,90,0.55)');
  glow.addColorStop(1, 'rgba(255,190,90,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(sunX - sunR * 4, sunY - sunR * 4, sunR * 8, sunR * 8);
  ctx.fillStyle = '#ffcf7e';
  ctx.beginPath(); ctx.arc(sunX, sunY, sunR, 0, Math.PI * 2); ctx.fill();

  // 两层远山剪影（正弦叠加轮廓，视差系数不同）。大气透视：远山应比天空浅而灰（混向地平线暖色），深蓝剪影贴在橙色
  // 地平线上会像 UFO 悬浮（远景修复 bug 实测）；近层比远层更深更近。
  const mountains = [
    { k: 0.12, amp: VH * 0.038, base: horizonY + 2, color: '#7f6a5b', seed: 1.7 },
    { k: 0.3, amp: VH * 0.05, base: horizonY + 2, color: '#5f5d62', seed: 4.2 },
  ];
  for (const m of mountains) {
    ctx.fillStyle = m.color;
    ctx.beginPath();
    ctx.moveTo(0, m.base);
    for (let x = 0; x <= VW; x += 8) {
      const t = (x + skyShift * m.k) * 0.006;
      const h = Math.sin(t * 1.0 + m.seed) * 0.5 + Math.sin(t * 2.3 + m.seed * 2) * 0.3 + Math.sin(t * 4.1 + m.seed * 3) * 0.2;
      ctx.lineTo(x, m.base - (0.55 + 0.45 * h) * m.amp);
    }
    ctx.lineTo(VW, m.base);
    ctx.closePath();
    ctx.fill();
  }
}

/**
 * 伪 3D 主渲染：路面从近到远（画家算法 + maxy 裁剪），
 * 精灵从远到近（正确前后遮挡）。
 */
function renderFrame(ctx, VW, VH, track, race, assets, skyShift, shakeAmp) {
  const player = race.player;
  const baseSeg = track.findSegment(player.position);
  const basePercent = (player.position % SEG_LEN) / SEG_LEN;
  const playerSeg = track.findSegment(player.position + PLAYER_Z);
  const playerPercent = ((player.position + PLAYER_Z) % SEG_LEN) / SEG_LEN;
  const playerY = lerp(playerSeg.p1.world.y, playerSeg.p2.world.y, playerPercent);

  // 出界/碰撞抖动
  let shx = 0, shy = 0;
  if (shakeAmp > 0) { shx = (Math.random() - 0.5) * 22 * shakeAmp; shy = (Math.random() - 0.5) * 12 * shakeAmp; }

  // 地平线（随坡度起伏 + 抖动）
  const horizonY = VH * 0.5 - playerY * 0.06 + shy * 0.4;
  _dbg_horizonY = Math.round(horizonY); _dbg_playerY = Math.round(playerY);   // QA 钩子读取
  renderSky(ctx, VW, VH, horizonY, skyShift + shx * 0.5);
  // 地平线以下先铺草色底：坡顶陡降时近处路面行被背面剔除/山脊剔除后，
  // 行覆盖提前停止，底部区域若不铺底会露出上一帧残影
  // （实测 d11 全屏灰幕+白色竖条残影的根因）。空缺区域 = 相机与首个
  // 可见路行之间的近场地形（坡侧草地），近场基本无雾 → 用纯草色。
  ctx.fillStyle = fogColor('#3a7430', 0);
  ctx.fillRect(0, horizonY, VW, VH - horizonY);

  // AI 车挂段（渲染 & 碰撞都按段组织）
  for (const s of track.segments) s.cars.length = 0;
  for (const ai of race.ais) {
    track.findSegment(ai.z).cars.push(ai);
  }

  let maxy = VH;   // 用 let：L788 clipY = maxy = ... 会更新它（const 会每帧抛 TypeError）
  let x = 0;
  let dx = -(baseSeg.curve * basePercent);
  let clipY = VH;
  let farFog = 1;   // 最远已绘制路行的雾（空缺区填充用）

  // ─── 路面：近 → 远（每段画草地/路缘/路面/车道线） ───
  for (let n = 0; n < DRAW_DIST; n++) {
    const seg = track.segments[(baseSeg.index + n) % track.n];
    seg.looped = seg.index < baseSeg.index;
    seg.fog = fogF(n / DRAW_DIST);
    seg.clip = clipY;

    const camZ = player.position - (seg.looped ? track.length : 0);
    project(seg.p1, player.playerX * ROAD_WIDTH - x, playerY + CAMERA_HEIGHT, camZ, VW, VH);
    project(seg.p2, player.playerX * ROAD_WIDTH - x - dx, playerY + CAMERA_HEIGHT, camZ, VW, VH);

    x += dx;
    dx += seg.curve;

    // 路行压回地平线：陡坡爬升时远端行 p2.y 会升破天际线且行高反转
    // （实测 rows：h 5→72 反转、路面捅到 y211-322 < horizonY，成"高塔"），
    // 整行高于地平线的行会被背面剔除、部分伸出的行压缩在地平线处 ——
    // 标准 pseudo-3D 坡顶表现（路在 horizon 消失，不捅穿天空）
    if (seg.p2.screen.y < horizonY) seg.p2.screen.y = horizonY;
    if (seg.p1.screen.y < horizonY) seg.p1.screen.y = horizonY;

    // 三条件剔除：在相机后 / 背面朝向 / 被坡顶遮挡则跳过（经典算法）
    if (seg.p1.camera.z <= CAMERA_DEPTH || seg.p2.screen.y >= seg.p1.screen.y || seg.p2.screen.y >= maxy) continue;

    renderSegment(ctx, VW, seg);
    // maxy 记行的顶边（p2.y）：它是"已绘制最高点"，同时是精灵裁剪线——
    // 坡后被剔除路段上的车/树以 p1.y（行底）为裁剪线时，裁剪线在坡顶
    // 轮廓下方 100-200px，整车浮在裁剪线之上（实测 lap_11 黄车悬空）
    clipY = maxy = seg.p2.screen.y;
    farFog = seg.fog;
  }

  // 坡顶遮挡空缺区（horizonY → maxy 之间无路行的地带）：按最远已绘制
  // 路行的雾档重涂。固定无雾草绿在远场空缺（上坡坡顶）与天际线雾色
  // 脱节，看起来像"道路断进草墙"（实测 t06）；近场空缺 fog≈1 仍为草绿。
  if (maxy > horizonY) {
    ctx.fillStyle = fogColor('#3a7430', Math.round((1 - farFog) * (FOG_STEPS - 1)));
    ctx.fillRect(0, horizonY, VW, maxy - horizonY);
  }

  // ─── 精灵（装饰 + AI 车）：远 → 近 ───
  // ?nosprites：诊断开关隐藏全部精灵（定位 tan 横带来源用）。
  for (let n = DRAW_DIST - 1; n > 0 && !NOSPRITES; n--) {
    const seg = track.segments[(baseSeg.index + n) % track.n];
    // 跳过"还没投影/在相机后"的段；上坡顶背面的精灵交给 clip 裁剪（Jake Gordon 同款）
    if (seg.p1.camera.z <= CAMERA_DEPTH) continue;

    // 远景精灵随雾淡出（与路面雾一致，否则远景车贴在雾色路面上突兀）
    ctx.globalAlpha = seg.fog;

    for (const ai of seg.cars) {
      const percent = (ai.z % SEG_LEN) / SEG_LEN;
      const scale = lerp(seg.p1.screen.scale, seg.p2.screen.scale, percent);
      const sx = lerp(seg.p1.screen.x, seg.p2.screen.x, percent) + scale * ai.offset * ROAD_WIDTH * VW / 2;
      const sy = lerp(seg.p1.screen.y, seg.p2.screen.y, percent);
      const img = assets.rear[ai.def.key];
      const drawW = scale * CAR_WORLD_W * VW / 2;
      // 接地阴影：无影车贴图在远处（尤其雾带里路面几乎不可见时）会"漂浮"
      // ——椭圆压在路面上、车精灵画在其上，车轮有着地感；随 seg.fog
      // 一同淡出，并按 seg.clip 垂直裁剪（坡后车的影子不画到坡面上）。
      if (drawW > 3) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, VW, seg.clip);
        ctx.clip();
        ctx.beginPath();
        ctx.ellipse(sx, sy, drawW * 0.44, Math.max(1.5, drawW * 0.13), 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(0,0,0,0.38)';
        ctx.fill();
        ctx.restore();
      }
      if (img) {
        const drawH = drawW * (img.height / img.width);
        drawClipped(ctx, img, sx - drawW / 2, sy - drawH, drawW, drawH, seg.clip);
      }
    }
    // 装饰精灵雾化衰减更陡（fog²）：饱和绿树贴在土黄雾底上对比突兀、
    // 地平线上方易出"漂浮深色小条"（远景修复 bug 实测）；AI 车保持 seg.fog
    // （比赛信息可见性优先）
    ctx.globalAlpha = seg.fog * seg.fog;
    for (const sp of seg.sprites) {
      const img = assets.scenery[sp.type][0];   // 每类多张时按段索引轮换
      const imgs = assets.scenery[sp.type];
      const im = imgs.length ? imgs[seg.index % imgs.length] : img;
      if (!im) continue;
      const scale = seg.p1.screen.scale;
      const sx = seg.p1.screen.x + scale * sp.offset * ROAD_WIDTH * VW / 2;
      const sy = seg.p1.screen.y;
      const drawW = scale * sp.size * VW / 2;
      const drawH = drawW * (im.height / im.width);
      // 接地阴影：同 AI 车（石头无影在远处同样漂浮）；globalAlpha 已是
      // fog²，影子随距离平方淡出更陡
      if (drawW > 3) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, VW, seg.clip);
        ctx.clip();
        ctx.beginPath();
        ctx.ellipse(sx, sy, drawW * 0.42, Math.max(1.5, drawW * 0.12), 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(0,0,0,0.30)';
        ctx.fill();
        ctx.restore();
      }
      drawClipped(ctx, im, sx - drawW / 2, sy - drawH, drawW, drawH, seg.clip);
    }
  }
  ctx.globalAlpha = 1;   // 精灵绘制后恢复（speedLines/驾驶舱不透明绘制）
}

/** 带遮挡的精灵绘制（山坡挡住的部分不画）。*/
function drawClipped(ctx, img, dx, dy, dw, dh, clipY) {
  const clipH = clipY ? Math.max(0, dy + dh - clipY) : 0;
  if (clipH < dh && dw > 0.5 && dh > 0.5) {
    const srcH = img.height * (1 - clipH / dh);
    if (srcH > 0) ctx.drawImage(img, 0, 0, img.width, srcH, dx, dy, dw, dh - clipH);
  }
}

/**
 * 段雾色表：预计算「颜色 × 雾档」的混合串，避免渲染循环里每帧
 * parseInt + 模板字符串（260 段 × 4 面 × 60fps ≈ 6 万次/s 的字符串分配）。雾向天色 (199,138,75) 混合（黄昏地平线色）。
 */
const FOG_STEPS = 48;
const _fogTable = {};
function fogColor(hex, fogIdx) {
  // fogIdx: 0 = 最近（原色），FOG_STEPS-1 = 最远（最浓天色）
  const key = hex + fogIdx;
  let v = _fogTable[key];
  if (v) return v;
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  const t = fogIdx / (FOG_STEPS - 1);
  v = `rgb(${Math.round(r * (1 - t) + 199 * t)},${Math.round(g * (1 - t) + 138 * t)},${Math.round(b * (1 - t) + 75 * t)})`;
  _fogTable[key] = v;
  return v;
}

/** 单段路面绘制：草地/路缘/路面/车道线/起点格。*/
function renderSegment(ctx, VW, seg) {
  const p1 = seg.p1.screen, p2 = seg.p2.screen;
  const fogIdx = Math.round((1 - seg.fog) * (FOG_STEPS - 1));
  const alt = Math.floor(seg.index / 3) % 2;    // 颜色交替节拍（3 段一组）

  const grass = alt ? '#3f7d34' : '#3a7430';
  const road = alt ? '#6b7078' : '#656a72';
  const rumble = alt ? '#c8402e' : '#e8ecef';
  const lane = alt ? '#d8dce0' : '#c9ced4';

  // 草地整行（路两侧到画布边）。陡坡近段单段可覆盖数百屏行，单色平铺
  // 会成"墙面感"（交替是按段的，救不了单段）——行高 > 60px 时改行内
  // 垂直渐变：顶部多
  // 6 档雾 = 远处距离衰减近似，破坏平坦感。
  const grassC = fogColor(grass, fogIdx);
  if (p1.y - p2.y > 60) {
    const grad = ctx.createLinearGradient(0, p2.y, 0, p1.y);
    grad.addColorStop(0, fogColor(grass, Math.min(fogIdx + 6, FOG_STEPS - 1)));
    grad.addColorStop(1, grassC);
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = grassC;
  }
  ctx.fillRect(0, p2.y, VW, p1.y - p2.y);
  // 路缘（左右两条）
  poly(ctx, p1.x - p1.w * 1.14, p1.y, p1.x - p1.w, p1.y, p2.x - p2.w, p2.y, p2.x - p2.w * 1.14, p2.y, fogColor(rumble, fogIdx));
  poly(ctx, p1.x + p1.w * 1.14, p1.y, p1.x + p1.w, p1.y, p2.x + p2.w, p2.y, p2.x + p2.w * 1.14, p2.y, fogColor(rumble, fogIdx));
  // 路面
  poly(ctx, p1.x - p1.w, p1.y, p1.x + p1.w, p1.y, p2.x + p2.w, p2.y, p2.x - p2.w, p2.y, fogColor(road, fogIdx));

  // 车道线（3 车道 2 条虚线）
  if (alt) {
    const lw1 = p1.w * 0.016, lw2 = p2.w * 0.016;
    for (let l = 1; l < LANES; l++) {
      const off = -1 + (2 / LANES) * l;
      poly(ctx,
        p1.x + p1.w * off - lw1, p1.y, p1.x + p1.w * off + lw1, p1.y,
        p2.x + p2.w * off + lw2, p2.y, p2.x + p2.w * off - lw2, p2.y, fogColor(lane, fogIdx));
    }
  }
  // 起点线：黑白格两行（段 0-1）
  if (seg.index === 0 || seg.index === 1) {
    const cells = 8;
    for (let i = 0; i < cells; i++) {
      const offA = -1 + (2 * i) / cells, offB = -1 + (2 * (i + 1)) / cells;
      if ((i + seg.index) % 2 === 0) {
        poly(ctx,
          p1.x + p1.w * offA, p1.y, p1.x + p1.w * offB, p1.y,
          p2.x + p2.w * offB, p2.y, p2.x + p2.w * offA, p2.y, fogColor('#e8ecef', Math.round(fogIdx * 0.4)));
      }
    }
  }
}

function poly(ctx, x1, y1, x2, y2, x3, y3, x4, y4, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.lineTo(x3, y3);
  ctx.lineTo(x4, y4);
  ctx.closePath();
  ctx.fill();
}

/** 方向盘 + 挡风玻璃（第一人称驾驶舱，全部程序化）。*/
function renderCockpit(ctx, VW, VH, player, tSec) {
  const sp = clamp(player.speed / (MAX_SPEED * player.def.maxMul), 0, 1);

  // ─── 方向盘（画面下方，随转向转动） ───
  const wheelR = Math.min(VW, VH) * 0.13;
  const wx = VW / 2, wy = VH - wheelR * 0.55;
  ctx.save();
  ctx.translate(wx, wy);
  ctx.rotate(player.steerVis * 0.42);
  ctx.strokeStyle = 'rgba(20,23,28,0.92)';
  ctx.lineWidth = wheelR * 0.16;
  ctx.beginPath(); ctx.arc(0, 0, wheelR, 0, Math.PI * 2); ctx.stroke();
  ctx.lineWidth = wheelR * 0.07;
  for (const a of [0, Math.PI / 3, 2 * Math.PI / 3, -Math.PI / 3, -2 * Math.PI / 3]) {
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * wheelR * 0.2, Math.sin(a) * wheelR * 0.2);
    ctx.lineTo(Math.cos(a) * wheelR * 0.92, Math.sin(a) * wheelR * 0.92);
    ctx.stroke();
  }
  ctx.restore();

  // ─── 仪表台底板（底部弧形暗面） ───
  const dashH = VH * 0.16;
  const dg = ctx.createLinearGradient(0, VH - dashH, 0, VH);
  dg.addColorStop(0, 'rgba(14,17,22,0.10)');
  dg.addColorStop(0.35, 'rgba(14,17,22,0.66)');
  dg.addColorStop(1, 'rgba(10,12,16,0.97)');
  ctx.fillStyle = dg;
  ctx.beginPath();
  ctx.moveTo(0, VH);
  ctx.lineTo(0, VH - dashH * 0.35);
  ctx.quadraticCurveTo(VW / 2, VH - dashH * 1.5, VW, VH - dashH * 0.35);
  ctx.lineTo(VW, VH);
  ctx.closePath();
  ctx.fill();

  // ─── 速度表（左下弧形仪表） ───
  const gr = Math.min(VW, VH) * 0.085;
  const gx = VW * 0.145, gy = VH - gr * 0.9;
  const a0 = Math.PI * 0.75, a1 = Math.PI * 2.25;   // 表盘范围 270°
  ctx.fillStyle = 'rgba(12,15,20,0.85)';
  ctx.beginPath(); ctx.arc(gx, gy, gr * 1.22, 0, Math.PI * 2); ctx.fill();
  // 刻度弧（底弧 + 速度弧 + 红区）
  ctx.lineCap = 'round';
  ctx.lineWidth = gr * 0.16;
  ctx.strokeStyle = 'rgba(90,100,115,0.5)';
  ctx.beginPath(); ctx.arc(gx, gy, gr, a0, a1); ctx.stroke();
  ctx.strokeStyle = 'rgba(210,60,40,0.75)';
  ctx.beginPath(); ctx.arc(gx, gy, gr, a0 + (a1 - a0) * 0.82, a1); ctx.stroke();
  ctx.strokeStyle = '#f67405';
  ctx.beginPath(); ctx.arc(gx, gy, gr, a0, a0 + (a1 - a0) * sp); ctx.stroke();
  // 刻度线
  ctx.lineWidth = gr * 0.05;
  ctx.strokeStyle = 'rgba(200,210,220,0.65)';
  for (let i = 0; i <= 10; i++) {
    const a = a0 + (a1 - a0) * (i / 10);
    ctx.beginPath();
    ctx.moveTo(gx + Math.cos(a) * gr * 1.08, gy + Math.sin(a) * gr * 1.08);
    ctx.lineTo(gx + Math.cos(a) * gr * 1.2, gy + Math.sin(a) * gr * 1.2);
    ctx.stroke();
  }
  // 读数
  ctx.fillStyle = '#e8ecf0';
  ctx.font = `bold ${Math.round(gr * 0.52)}px Consolas, monospace`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(String(Math.round(player.speed / 37.5)), gx, gy + gr * 0.28);
  ctx.font = `${Math.round(gr * 0.26)}px 'Microsoft YaHei', sans-serif`;
  ctx.fillStyle = 'rgba(200,210,220,0.7)';
  ctx.fillText('km/h', gx, gy + gr * 0.66);

  // ─── 档位（右下） ───
  const gear = player.speed < 40 ? 'N' : String(1 + Math.min(5, Math.floor(sp * 5.999)));
  const gx2 = VW * 0.855, gy2 = VH - gr * 0.9;
  ctx.fillStyle = 'rgba(12,15,20,0.85)';
  ctx.beginPath(); ctx.arc(gx2, gy2, gr * 1.02, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = sp > 0.82 ? '#ff5f45' : '#e8ecf0';
  ctx.font = `bold ${Math.round(gr * 0.85)}px Consolas, monospace`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(gear, gx2, gy2);
  ctx.font = `${Math.round(gr * 0.24)}px 'Microsoft YaHei', sans-serif`;
  ctx.fillStyle = 'rgba(200,210,220,0.7)';
  ctx.fillText('GEAR', gx2, gy2 + gr * 0.62);

  // ─── 引擎盖（画面底部车色渐变） ───
  const hoodH = VH * 0.075;
  const hg = ctx.createLinearGradient(0, VH - hoodH * 2.2, 0, VH);
  hg.addColorStop(0, 'rgba(0,0,0,0)');
  hg.addColorStop(1, player.def.color);
  ctx.globalAlpha = 0.85;
  ctx.fillStyle = hg;
  ctx.beginPath();
  ctx.moveTo(VW * 0.16, VH);
  ctx.quadraticCurveTo(VW / 2, VH - hoodH * 1.7, VW * 0.84, VH);
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha = 1;

  // ─── 挡风玻璃暗角（vignette） ───
  const vg = ctx.createRadialGradient(VW / 2, VH * 0.42, VH * 0.35, VW / 2, VH * 0.42, VH * 0.95);
  vg.addColorStop(0, 'rgba(0,0,0,0)');
  vg.addColorStop(1, 'rgba(0,0,0,0.38)');
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, VW, VH);

  // ─── 后视镜（左上角小窗：显示正后方最近的 AI 车，若有） ───
  // 由 updateRearview 提供（init 里算好 _rearview），这里只读取
  const mv = race_rearview_state();
  if (mv && mv.img) {
    const mw = VW * 0.11, mh = mw * 0.42;
    const mx = VW * 0.035, my = VH * 0.06;
    ctx.fillStyle = 'rgba(10,13,17,0.92)';
    ctx.fillRect(mx - 4, my - 4, mw + 8, mh + 8);
    // 按纵横比 contain 进镜框（车尾图≈方形，直接拉成 0.42 宽高比会压扁）
    const sc = Math.min(mw / mv.img.width, mh / mv.img.height);
    const dw = mv.img.width * sc, dh = mv.img.height * sc;
    ctx.drawImage(mv.img, mx + (mw - dw) / 2, my + (mh - dh) / 2, dw, dh);
    ctx.strokeStyle = 'rgba(200,210,220,0.35)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(mx - 4, my - 4, mw + 8, mh + 8);
    ctx.fillStyle = 'rgba(200,210,220,0.45)';
    ctx.font = `${Math.round(VH * 0.018)}px 'Microsoft YaHei', sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText('后方 ' + (mv.dist != null ? Math.round(mv.dist / 100) + 'm' : '—'), mx, my + mh + 16);
  }
}

/** 后视镜状态（模块级小寄存器，避免改 renderCockpit 签名）。*/
let _rearview = null;
let _dbg_horizonY = 0, _dbg_playerY = 0;   // QA 钩子：renderFrame 每帧寄存地平线/玩家高度
function race_rearview_state() { return _rearview; }

/** 小地图底图（段中心线 2D 投影，一次性画好）。*/
function renderMinimapBase(track) {
  const c = document.createElement('canvas');
  c.width = 210; c.height = 150;
  const g = c.getContext('2d');
  // 包围盒
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of track.segments) {
    minX = Math.min(minX, s.mapX); maxX = Math.max(maxX, s.mapX);
    minY = Math.min(minY, s.mapY); maxY = Math.max(maxY, s.mapY);
  }
  const s = Math.min(190 / (maxX - minX || 1), 130 / (maxY - minY || 1));
  const ox = (210 - (maxX - minX) * s) / 2 - minX * s;
  const oy = (150 - (maxY - minY) * s) / 2 - minY * s;
  g.clearRect(0, 0, 210, 150);
  const path = new Path2D();
  path.moveTo(ox + track.segments[0].mapX * s, oy + track.segments[0].mapY * s);
  for (let i = 2; i < track.n; i += 2) {
    path.lineTo(ox + track.segments[i].mapX * s, oy + track.segments[i].mapY * s);
  }
  g.lineJoin = 'round';
  g.strokeStyle = '#333c47'; g.lineWidth = 8; g.stroke(path);
  g.strokeStyle = '#8b96a5'; g.lineWidth = 4; g.stroke(path);
  g.fillStyle = '#f67405';
  // 起点标记：手绘折线起点在 WP[0]（不再位于 map(0,0)，须按段坐标定位）
  g.fillRect(ox + track.segments[0].mapX * s - 3, oy + track.segments[0].mapY * s - 3, 6, 6);   // 起点标记
  return { canvas: c, s, ox, oy };
}

/* ══════════════════════════ 10. 屏幕速度线 ══════════════════════════ */

class SpeedLines {
  constructor() { this.list = []; }
  /** 高速时屏幕边缘放射细线（速度感）。speed01 ∈
[0,1]。*/
  update(dt, speed01, VW, VH) {
    if (speed01 > 0.55 && Math.random() < speed01 * 0.85) {
      const a = Math.random() * Math.PI * 2;
      const r0 = Math.min(VW, VH) * (0.36 + Math.random() * 0.2);
      this.list.push({
        a, r0,
        len: 40 + speed01 * 130,
        life: 0, ttl: 0.16 + Math.random() * 0.12,
      });
    }
    for (let i = this.list.length - 1; i >= 0; i--) {
      const p = this.list[i];
      p.life += dt;
      if (p.life > p.ttl) this.list.splice(i, 1);
    }
    if (this.list.length > 60) this.list.splice(0, this.list.length - 60);
  }
  draw(ctx, VW, VH) {
    const cx = VW / 2, cy = VH * 0.45;
    ctx.lineCap = 'round';
    for (const p of this.list) {
      const t = p.life / p.ttl;
      const r = p.r0 + t * 220;
      const alpha = 0.28 * (1 - t);
      ctx.strokeStyle = `rgba(235,240,246,${alpha})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(p.a) * r, cy + Math.sin(p.a) * r);
      ctx.lineTo(cx + Math.cos(p.a) * (r + p.len), cy + Math.sin(p.a) * (r + p.len));
      ctx.stroke();
    }
  }
}

/* ══════════════════════════ 11. 比赛控制 ══════════════════════════ */

class Race {
  constructor(track) {
    this.track = track;
    this.state = 'idle';        // idle | countdown | racing | finished
    this.time = 0;
    this.countdown = 0;
    this.player = null;
    this.ais = [];
    this.events = [];
    this.rubberBand = true;
    this.difficulty = 'normal';
    this.skyShift = 0;          // 天空视差累计（弯度 × 速度）
    this.shakeT = 0;
  }

  /** 组车：玩家 + 5 AI（AI 用剩余车型），发车格交错摆放。*/
  setup(playerDef, playerName, difficulty) {
    const track = this.track;
    this.difficulty = difficulty;
    this.player = new PlayerCar(playerDef, true);
    this.player.name = playerName || '玩家';
    this.player.placeGrid(track, 7, 0.42);          // 玩家最后一位
    this.ais = [];
    const others = CAR_DEFS.filter(d => d.key !== playerDef.key);
    for (let i = 0; i < 5; i++) {
      const ai = new AICar(others[i % others.length], AI_NAMES[i]);
      // 玩家前方 4.2~7.4 段交错：最近 AI 距玩家 ≥840 单位。旧配方 (6-i)*1.15
      // 使 AI0 距玩家仅 20 单位——路段跨在相机上被精灵循环剔除（隐形）、
      // AI1 在 250 单位处 billboard 占满整屏，倒计时视角全坏（实测 t03）
      ai.z = track.length - (2.8 - i * 0.6) * SEG_LEN;
      ai.offset = (i % 2 === 0 ? -1 : 1) * 0.42;
      ai.aiBase = 0.90 + i * 0.022;
      ai.speed = 0;
      ai.lap = -1;             // 与玩家同规则：发车格不算圈
      ai._lap0 = Math.floor(ai.z / track.length);   // 圈数锚点（与 PlayerCar._lap0 同语义）
      this.ais.push(ai);
    }
    this.state = 'countdown';
    this.countdown = 3.8;
    this.time = 0;
    this.events = [];
    this.skyShift = 0;
    this._rearCache = null;
  }

  /** 单个 AI 的综合速度系数（难度 × 车辆基准 × 橡皮筋）。*/
  aiSpeedFactor(ai) {
    const df = { easy: 0.80, normal: 0.90, hard: 0.97 }[this.difficulty] || 0.9;
    let f = df * ai.aiBase;
    if (this.rubberBand && this.player) {
      const gap = this.player.total - ai.z;   // 玩家里程 - AI 里程
      if (gap > 14000) f *= 1.07;
      else if (gap < -14000) f *= 0.94;
    }
    return f;
  }

  /** 单帧推进。playerInput 为玩家输入快照（AI 车自带脑）。*/
  update(dt, playerInput) {
    const track = this.track;
    this.events = [];
    if (this.state === 'countdown') {
      const before = Math.ceil(this.countdown - 0.8);
      this.countdown -= dt;
      const after = Math.ceil(this.countdown - 0.8);
      if (after !== before && after >= 0) this.events.push({ type: 'count', n: after });
      if (this.countdown <= 0) {
        this.state = 'racing';
        this.events.push({ type: 'go' });
        this.player.lapStart = 0;
        for (const ai of this.ais) ai.lapStart = 0;
      }
      return;
    }
    if (this.state !== 'racing') return;
    this.time += dt;

    // ─── 玩家物理 ───
    const p = this.player;
    p.update(dt, playerInput, track);
    this.skyShift += track.findSegment(p.position).curve * (p.speed / MAX_SPEED) * 42 * dt;

    // ─── AI 推进 ───
    const all = [p, ...this.ais];
    for (const ai of this.ais) {
      driveLaneCar(ai, track, all, this.aiSpeedFactor(ai), dt);
      // AI 弯中轻微外甩（视觉真实感，不影响完赛）
      const c = track.findSegment(ai.z).curve;
      ai.offset += c * (ai.speed / MAX_SPEED) ** 2 * 0.05 * dt;
      ai.offset = clamp(ai.offset, -0.95, 0.95);
    }

    // ─── 圈数与完赛（lapNow = floor(absZ/L) - 发车圈锚点 - 1，首次过线为 0） ───
    this._checkLap(p, Math.floor(p.absZ() / track.length) - p._lap0 - 1, true);
    for (const ai of this.ais) {
      this._checkLap(ai, Math.floor(ai.z / track.length) - ai._lap0 - 1, false);
    }

    // ─── 玩家 vs AI 碰撞（追尾惩罚） ───
    for (const ai of this.ais) {
      // 环形距离：正 = 对方在前
      let dzR = (ai.z % track.length) - p.position;
      if (dzR > track.length / 2) dzR -= track.length;
      if (dzR < -track.length / 2) dzR += track.length;
      if (Math.abs(dzR) < CAR_WORLD_W * 0.35 && Math.abs(ai.offset - p.playerX) < 0.46) {
        if (dzR > 0 && p.speed > ai.speed) {
          // 追尾前车：先记冲击力再减速（顺序反了 force 恒为下限）
          const force = clamp((p.speed - ai.speed) / 6000, 0.2, 1);
          p.speed = Math.min(p.speed, ai.speed * 0.55);
          p.position -= 60;   // 略微回弹防止穿模
          this.events.push({ type: 'collide', force, player: true });
        } else if (dzR < 0 && ai.speed > p.speed) {
          // 被追尾：AI 让线（driveLaneCar 下一帧处理），轻推玩家
          p.speed = Math.max(p.speed * 0.96, 200);
          this.events.push({ type: 'collide', force: 0.25, player: true });
        }
      }
    }

    // ─── 玩家 vs 路边装饰碰撞（出界才会遇到） ───
    const pSeg = track.findSegment(p.position + PLAYER_Z);
    for (const sp of pSeg.sprites) {
      if (Math.abs(p.playerX - sp.offset) < sp.size / ROAD_WIDTH * 0.30 + 0.22) {
        if (p.speed > 1400) {
          this.events.push({ type: 'collide', force: clamp(p.speed / 10000, 0.3, 1), player: true });
        }
        p.speed *= 0.15;   // 撞树/岩：速度几乎清零
        p.playerX += (p.playerX - sp.offset > 0 ? 1 : -1) * 0.18;
        break;
      }
    }

    if (this.shakeT > 0) this.shakeT -= dt;

    // 玩家完赛后巡游 1.4s 进结算
    if (p.finished && this.state === 'racing' && this.time - p.finishTime > 1.4) {
      this.state = 'finished';
      this.events.push({ type: 'raceOver' });
    }
  }

  /** 圈数推进核心逻辑（玩家/AI 通用字段）。*/
  _checkLap(car, lapNow, isPlayer) {
    if (lapNow > car.lap) {
      car.lap = lapNow;
      const lapTime = this.time - car.lapStart;
      car.lapStart = this.time;
      if (lapNow >= 1) {
        car.lapTimes.push(lapTime);
        if (car.bestLap == null || lapTime < car.bestLap) car.bestLap = lapTime;
      }
      if (car.lap >= TOTAL_LAPS && !car.finished) {
        car.finished = true;
        car.finishTime = this.time;
        this.events.push({ type: isPlayer ? 'playerFinish' : 'aiFinish', car });
      } else if (isPlayer && lapNow >= 1) {
        this.events.push({ type: 'playerLap', lap: car.lap, lapTime });
      }
    }
  }

  /** 名次（按完赛时间或进度排序）。*/
  order() {
    const all = [this.player, ...this.ais];
    const abs = c => (c.absZ ? c.absZ() : c.z);
    return [...all].sort((a, b) => {
      if (a.finished && b.finished) return a.finishTime - b.finishTime;
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      return abs(b) - abs(a);
    });
  }
}

/* ══════════════════════════ 12. HUD / 屏幕 / 排行榜 ══════════════════════════ */

function $(id) { return document.getElementById(id); }

function showToast(msg, ms) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.add('hidden'), ms || 2400);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function fmtBoardRow(rank, entry, me) {
  return `<div class="res-row${me ? ' me' : ''}">
    <span class="res-rank">#${rank}</span>
    <span class="res-chip" style="background:${entry.color || '#888'}"></span>
    <span class="res-name">${escapeHtml(entry.name)}</span>
    <span class="res-time mono">${fmtTime(entry.totalTime)}</span>
    <span class="res-time mono">${fmtTime(entry.bestLap)}</span>
  </div>`;
}

async function postLeaderboard(payload) {
  try {
    const r = await fetch('/api/leaderboard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error(await r.text());
    return true;
  } catch (e) {
    showToast('排行榜提交失败（服务器未启动？）');
    return false;
  }
}

async function showLeaderboard() {
  const list = $('board-list');
  list.textContent = '加载中…';
  try {
    const r = await fetch('/api/leaderboard?track=' + encodeURIComponent(TRACKS[selectedTrack].key));
    if (!r.ok) throw new Error('http ' + r.status);
    const data = await r.json();
    const rows = (data.list || []).map((e, i) => fmtBoardRow(i + 1, e, false)).join('');
    list.innerHTML = rows
      ? '<div class="res-row head"><span>名次</span><span></span><span>车手</span><span class="res-time">总时间</span><span class="res-time">最快圈</span></div>' + rows
      : '暂无记录，快来创造第一个！';
  } catch (e) {
    list.textContent = '排行榜服务不可用（请先运行 python server.py）';
  }
}

/* ══════════════════════════ 13. 主循环与启动 ══════════════════════════ */

function init() {
  const canvas = $('game-canvas');
  const ctx = canvas.getContext('2d');
  const input = new Input();
  const audio = new AudioFX();
  let dpr = 1, VW = 0, VH = 0;

  // 赛道按所选重建（startRace 里 new），这里先建第一条兜底（QA 钩子/渲染循环依赖）
  let track = new SegmentTrack(TRACKS[0].recipe, TRACKS[0].mapWP);
  placeScenery(track);
  let race = new Race(track);
  let assets = null;
  let minimap = null;
  let speedLines = new SpeedLines();
  let selectedCar = 0;
  let lastT = performance.now();
  let fps = 60;
  const DEBUG = new URLSearchParams(location.search).has('debug');
  const AUTO = new URLSearchParams(location.search).has('auto');   // ?auto：autopilot 代驾（无头浏览器 QA 用）
  // QA 钩子：暴露玩家状态 + 近场 48 段的上一帧投影（定位渲染爆炸用）
  window.__race_debug = () => {
    const p = race.player;
    const baseSeg = track.findSegment(p.position);
    const rows = [];
    for (let n = 0; n < Math.min(DRAW_DIST, 260); n++) {
      const s = track.segments[(baseSeg.index + n) % track.n];
      rows.push([n, s.index, Math.round(s.p1.screen.y), Math.round(s.p2.screen.y),
        +s.p1.screen.scale.toFixed(5), Math.round(s.clip), s.looped ? 1 : 0,
        +s.fog.toFixed(3), Math.round((1 - s.fog) * 47),
        Math.round(s.p1.screen.x), Math.round(s.p1.screen.w),
        Math.round(s.p2.screen.x), Math.round(s.p2.screen.w)]);
    }
    return { pos: Math.round(p.position), spd: Math.round(p.speed), lap: p.lap,
      x: +p.playerX.toFixed(2), grass: p.onGrass ? 1 : 0, baseIdx: baseSeg.index,
      horizonY: _dbg_horizonY, playerY: _dbg_playerY, rows };
  };

  // 玩家代驾：复用 computeAI 的 vTarget/offsetTarget
  // 转向 = 走线反馈（朝目标收敛）+ 离心补偿（顶住弯道外甩）。与 tools/test_game_logic.js 同源
  function autopilotInput(p, trk, others) {
    const { vTarget, offsetTarget } = computeAI(p, trk, others, 0.88);
    const seg = trk.findSegment(p.position + PLAYER_Z);
    const spd01 = p.speed / (MAX_SPEED * p.def.maxMul);
    const dxRate = STEER_RATE * (0.25 + 0.75 * spd01) * Math.sqrt(p.def.gripMul);
    const centri = dxRate * spd01 * seg.curve * CENTRIFUGAL / Math.sqrt(p.def.gripMul);
    const fb = (offsetTarget - p.playerX) * 3.0;
    return {
      throttle: p.speed < vTarget - 100 ? 1 : 0,
      brake: p.speed > vTarget + 800 ? 1 : 0,
      steer: clamp(fb + centri / (dxRate || 1), -1, 1),
      handbrake: false,
    };
  }

  function resize() {
    dpr = window.devicePixelRatio || 1;
    VW = window.innerWidth; VH = window.innerHeight;
    canvas.width = Math.round(VW * dpr);
    canvas.height = Math.round(VH * dpr);
  }
  window.addEventListener('resize', resize);
  resize();

  const SCREENS = ['screen-title', 'screen-select', 'screen-results', 'screen-board', 'screen-pause'];
  function showScreen(id) {
    for (const s of SCREENS) $(s).classList.toggle('hidden', s !== id);
    $('hud').classList.toggle('hidden', id !== null);
    $('touch-controls').classList.toggle('hidden', id !== null || !('ontouchstart' in window));
  }
  function hideScreens() {
    for (const s of SCREENS) $(s).classList.add('hidden');
    $('hud').classList.remove('hidden');
    if ('ontouchstart' in window) $('touch-controls').classList.remove('hidden');
  }

  /** 赛道缩略图：mapWP 折线经 Catmull-Rom 闭环样条平滑，归一画进小画布（含起点标记）。*/
  function renderTrackThumb(mapWP, w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    const m = mapWP.length, K = 16;
    const cr = (a, b, c2, d, t) => {
      const t2 = t * t, t3 = t2 * t;
      return 0.5 * (2 * b + (-a + c2) * t + (2 * a - 5 * b + 4 * c2 - d) * t2 + (-a + 3 * b - 3 * c2 + d) * t3);
    };
    const pts = [];
    for (let i = 0; i < m; i++) {
      const p0 = mapWP[(i - 1 + m) % m], p1 = mapWP[i], p2 = mapWP[(i + 1) % m], p3 = mapWP[(i + 2) % m];
      for (let k = 0; k < K; k++) {
        const t = k / K;
        pts.push([cr(p0[0], p1[0], p2[0], p3[0], t), cr(p0[1], p1[1], p2[1], p3[1], t)]);
      }
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    const s = Math.min((w - 18) / (maxX - minX || 1), (h - 18) / (maxY - minY || 1));
    const ox = (w - (maxX - minX) * s) / 2 - minX * s;
    const oy = (h - (maxY - minY) * s) / 2 - minY * s;
    g.lineJoin = 'round';
    const path = new Path2D();
    path.moveTo(ox + pts[0][0] * s, oy + pts[0][1] * s);
    for (let i = 1; i < pts.length; i++) path.lineTo(ox + pts[i][0] * s, oy + pts[i][1] * s);
    path.closePath();
    g.strokeStyle = '#333c47'; g.lineWidth = 8; g.stroke(path);
    g.strokeStyle = '#8b96a5'; g.lineWidth = 4; g.stroke(path);
    g.fillStyle = '#f67405';
    g.fillRect(ox + pts[0][0] * s - 3.5, oy + pts[0][1] * s - 3.5, 7, 7);   // 起点标记
    return c;
  }

  function buildTrackGrid() {
    const g = $('track-grid');
    g.innerHTML = '';
    TRACKS.forEach((t, i) => {
      const card = document.createElement('div');
      card.className = 'track-card' + (i === selectedTrack ? ' sel' : '');
      card.appendChild(renderTrackThumb(t.mapWP, 120, 84));
      const info = document.createElement('div');
      info.className = 'track-info';
      info.innerHTML = `<div class="track-name">${t.name}</div><div class="track-desc">${t.desc}</div>`;
      card.appendChild(info);
      card.onclick = () => { selectedTrack = i; buildTrackGrid(); audio.beep(520, 0.05, 0.06); };
      g.appendChild(card);
    });
  }

  function buildCarGrid() {
    const g = $('car-grid');
    g.innerHTML = '';
    CAR_DEFS.forEach((d, i) => {
      const card = document.createElement('div');
      card.className = 'car-card' + (i === selectedCar ? ' sel' : '');
      card.innerHTML = `<img src="/assets/cars/${d.key}.png" alt="${d.name}">
        <div class="car-name">${d.name}</div>
        <div class="car-stat">极速${'▲'.repeat(Math.round(d.maxMul * 4))} 加速${'▲'.repeat(Math.round(d.accMul * 4))} 抓地 ${'▲'.repeat(Math.round(d.gripMul * 4))}</div>`;
      card.onclick = () => { selectedCar = i; buildCarGrid(); audio.beep(520, 0.05, 0.06); };
      g.appendChild(card);
    });
  }

  async function startRace() {
    audio.ensure(); audio.resume();
    await assetsReady;   // 素材未就绪时等待（防 assets/minimap undefined 崩渲染）
    const tDef = TRACKS[selectedTrack];
    track = new SegmentTrack(tDef.recipe, tDef.mapWP);   // 每场比赛按所选赛道重建
    placeScenery(track);
    race = new Race(track);
    const playerDef = CAR_DEFS[selectedCar];
    const name = $('name-input').value.trim() || '无名车手';
    const diff = $('difficulty').value;
    minimap = renderMinimapBase(track);   // 小地图随赛道重建
    race.setup(playerDef, name, diff);
    hideScreens();
    speedLines = new SpeedLines();
    // 倒计时文案与提示音全部交给 count/go 事件，避免双触发
  }

  function showResults() {
    const player = race.player;
    const order = race.order();
    const rank = order.indexOf(player) + 1;
    $('results-title').textContent = rank === 1 ? '🏁 冠军！完美驾驶！' : `🏁 第 ${rank} 名完赛`;
    let html = '<div class="res-row head"><span>名次</span><span></span><span>车手</span><span class="res-time">总时间</span><span class="res-time">最快圈</span></div>';
    order.forEach((c, i) => {
      html += `<div class="res-row${c.isPlayer ? ' me' : ''}">
        <span class="res-rank">#${i + 1}</span>
        <span class="res-chip" style="background:${c.def.color}"></span>
        <span class="res-name">${escapeHtml(c.name)} · ${c.def.name}</span>
        <span class="res-time mono">${c.finished ? fmtTime(c.finishTime) : '—'}</span>
        <span class="res-time mono">${fmtTime(c.bestLap)}</span>
      </div>`;
    });
    $('results-table').innerHTML = html;
    showScreen('screen-results');
    if (player.finished) {
      postLeaderboard({
        name: player.name, car: player.def.key,
        totalTime: +player.finishTime.toFixed(3), bestLap: +(player.bestLap || 0).toFixed(3),
        track: TRACKS[selectedTrack].key,   // 排行榜按赛道区分
      }).then(ok => { if (ok) showToast('成绩已提交排行榜'); });
    }
  }

  function consumeEvents() {
    for (const e of race.events) {
      if (e.type === 'count') {
        const el = $('countdown');
        el.classList.remove('hidden');
        el.textContent = e.n > 0 ? e.n : 'GO!';
        el.className = e.n > 0 ? '' : 'go';
        el.style.animation = 'none'; void el.offsetWidth; el.style.animation = '';
        audio.beep(e.n > 0 ? 660 : 990, e.n > 0 ? 0.12 : 0.4, 0.16);
      } else if (e.type === 'go') {
        setTimeout(() => $('countdown').classList.add('hidden'), 750);
      } else if (e.type === 'collide' && e.player) {
        audio.thud(e.force);
        race.shakeT = 0.3;
      } else if (e.type === 'playerLap') {
        const fl = $('lap-flash');
        const p = race.player;
        const isBest = p.lapTimes.length && p.lapTimes[p.lapTimes.length - 1] === p.bestLap;
        fl.textContent = p.lap >= TOTAL_LAPS ? '' :
          (p.lap === TOTAL_LAPS - 1 ? '最后一圈！' : `第${p.lap + 1} 圈`);
        fl.classList.remove('hidden');
        fl.style.animation = 'none'; void fl.offsetWidth; fl.style.animation = '';
        setTimeout(() => fl.classList.add('hidden'), 1600);
        audio.lapDing();
        if (isBest) showToast(`新纪录 ${fmtTime(p.bestLap)}！`);
      } else if (e.type === 'playerFinish') {
        audio.lapDing();
      } else if (e.type === 'raceOver') {
        showResults();
      }
    }
  }

  function step(dt) {
    let playerInput = race.state === 'racing' ? input.snapshot() : { throttle: 0, brake: 0, steer: 0, handbrake: 0 };
    if (AUTO && race.state === 'racing') playerInput = autopilotInput(race.player, track, [race.player, ...race.ais]);
    race.update(dt, playerInput);
    consumeEvents();
    const p = race.player;
    speedLines.update(dt, clamp(p.speed / (MAX_SPEED * p.def.maxMul), 0, 1), VW, VH);
  }

  function updateRearview() {
    // 后视镜：找正后方（环形距离 -200 ~ -6500）最近的 AI 车
    const p = race.player;
    let best = null;
    for (const ai of race.ais) {
      let dz = ai.z % race.track.length - p.position;
      if (dz > race.track.length / 2) dz -= race.track.length;
      if (dz < -race.track.length / 2) dz += race.track.length;
      if (dz < -200 && dz > -6500) {
        if (!best || dz > best.dz) best = { ai, dz };
      }
    }
    _rearview = best ? { img: assets.rear[best.ai.def.key], dist: -best.dz } : null;
  }

  function updateHUD() {
    const p = race.player;
    if (!p) return;
    $('speed-num').textContent = Math.round(p.speed / 37.5);
    $('hud-lap').textContent = `${clamp(p.lap + 1, 1, TOTAL_LAPS)}/${TOTAL_LAPS}`;
    $('hud-pos').textContent = race.order().indexOf(p) + 1;
    if (race.state === 'racing') {
      $('hud-time').textContent = fmtTime(p.finished ? p.lapTimes[p.lapTimes.length - 1] : race.time - p.lapStart);
      $('hud-total').textContent = fmtTime(p.finished ? p.finishTime : race.time);
    }
    $('hud-best').textContent = fmtTime(p.bestLap);
    $('wrong-way').classList.add('hidden');   // lane 物理下不会逆行，常隐
    $('off-track-hint').classList.toggle('hidden', !p.onGrass || race.state !== 'racing');

    // 小地图
    const mg = $('minimap').getContext('2d');
    mg.clearRect(0, 0, 210, 150);
    mg.drawImage(minimap.canvas, 0, 0);
    const segOf = z => race.track.findSegment(z);
    const pSeg = segOf(p.position + PLAYER_Z);
    const drawDot = (mapX, mapY, r, color, ring) => {
      const mx = minimap.ox + mapX * minimap.s, my = minimap.oy + mapY * minimap.s;
      mg.beginPath();
      mg.arc(mx, my, r, 0, Math.PI * 2);
      mg.fillStyle = color;
      mg.fill();
      if (ring) { mg.lineWidth = 1.5; mg.strokeStyle = '#fff'; mg.stroke(); }
    };
    for (const ai of race.ais) {
      const s = segOf(ai.z);
      drawDot(s.mapX, s.mapY, 3, '#c8d2dc', false);
    }
    drawDot(pSeg.mapX, pSeg.mapY, 4, '#f67405', true);
  }

  function render() {
    const p = race.player;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 伪 3D 场景（含天空/路面/精灵）
    const shakeAmp = Math.max(race.shakeT > 0 ? race.shakeT / 0.3 : 0, p.offRoadShake * clamp(p.speed / 6000, 0, 1) * 0.7);
    renderFrame(ctx, VW, VH, track, race, assets, race.skyShift, shakeAmp);
    speedLines.draw(ctx, VW, VH);
    renderCockpit(ctx, VW, VH, p, race.time);

    if (DEBUG) {
      $('debug-overlay').classList.remove('hidden');
      $('debug-overlay').textContent =
        `fps ${fps.toFixed(0)}  pos ${p.position.toFixed(0)}  x ${p.playerX.toFixed(2)}  ` +
        `spd ${p.speed.toFixed(0)}  lap ${p.lap}  seg ${track.findSegment(p.position + PLAYER_Z).index}  grass ${p.onGrass}`;
    }
    updateHUD();
  }

  function loop(t) {
    requestAnimationFrame(loop);
    const dt = Math.min((t - lastT) / 1000, 0.05);
    fps = fps * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05;
    lastT = t;
    if (race.state === 'countdown' || race.state === 'racing') {
      step(dt);
      const p = race.player;
      const inp = input.snapshot();
      audio.update(
        clamp(p.speed / (MAX_SPEED * p.def.maxMul), 0, 1),
        race.state === 'racing' ? inp.throttle : inp.throttle * 0.6,
        (inp.handbrake && p.speed > 2000) ? 0.8 : 0,
        p.onGrass ? 1 : 0);
      updateRearview();
    }
    if (race.state !== 'idle') render();
  }

  window.addEventListener('keydown', e => input.onKeyDown(e));
  window.addEventListener('keyup', e => input.onKeyUp(e));
  input.handlers['p'] = () => togglePause();
  input.handlers['escape'] = () => togglePause();
  input.handlers['r'] = () => respawnPlayer();
  input.handlers['m'] = () => {
    audio.setMuted(!audio.muted);
    showToast(audio.muted ? '已静音' : '声音已开启');
  };

  function togglePause() {
    if (race.state === 'racing' || race.state === 'countdown') {
      race._prevState = race.state;
      race.state = 'idle';
      race.paused = true;
      showScreen('screen-pause');
    } else if (race.paused) {
      race.state = race._prevState || 'racing';
      race.paused = false;
      hideScreens();
      lastT = performance.now();
    }
  }

  function respawnPlayer() {
    if (race.state !== 'racing') return;
    const p = race.player;
    p.playerX = 0;      // 回到赛道中心
    p.speed *= 0.3;
    showToast('已回到赛道中心');
  }

  function bindTouch(id, prop) {
    const el = $(id);
    const on = e => { e.preventDefault(); input.touch[prop] = 1; };
    const off = e => { e.preventDefault(); input.touch[prop] = 0; };
    el.addEventListener('pointerdown', on);
    el.addEventListener('pointerup', off);
    el.addEventListener('pointerleave', off);
    el.addEventListener('pointercancel', off);
  }
  bindTouch('tc-left', 'left');
  bindTouch('tc-right', 'right');
  bindTouch('tc-gas', 'gas');
  bindTouch('tc-brake', 'brake');

  $('btn-start').onclick = () => { audio.ensure(); audio.resume(); showScreen('screen-select'); buildTrackGrid(); buildCarGrid(); };
  $('btn-back-title').onclick = () => showScreen('screen-title');
  $('btn-race').onclick = startRace;
  $('btn-again').onclick = startRace;
  $('btn-garage').onclick = () => { showScreen('screen-select'); buildTrackGrid(); buildCarGrid(); };
  $('btn-menu').onclick = () => { race.state = 'idle'; showScreen('screen-title'); };
  $('btn-board-title').onclick = () => { showScreen('screen-board'); showLeaderboard(); };
  $('btn-board-back').onclick = () => showScreen('screen-title');

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && (race.state === 'racing' || race.state === 'countdown')) togglePause();
  });

  // 素材就绪 promise：startRace 会 await 它，防止用户快速点进比赛时
  // assets/minimap 尚为 undefined（渲染帧直接 TypeError）。
  const assetsReady = (async () => {
    assets = await loadAssets();
    minimap = renderMinimapBase(track);
    // 注意：这里不能 showScreen('screen-title')——若用户已点进选车/开赛，
    // 会把人拽回标题屏并藏掉 HUD（比赛仍在底下跑，实测竞态）。
    // HTML 初始态就是标题屏，无需再次同步屏幕状态。
    requestAnimationFrame(t => { lastT = t; loop(t); });
  })();
}

// 浏览器启动入口（node 单测时跳过）
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}

// node 导出（tools/test_game_logic.js 用）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SegmentTrack, PlayerCar, AICar, Race, placeScenery, computeAI, driveLaneCar,
    ROAD_RECIPE, TRACKS, CAR_DEFS, TOTAL_LAPS, SEG_LEN, ROAD_WIDTH, MAX_SPEED, ACCEL, BRAKE,
    CAMERA_HEIGHT, CAMERA_DEPTH, PLAYER_Z, CENTRIFUGAL, STEER_RATE, DRAW_DIST,
    mulberry32, clamp, lerp, fmtTime, fogF,
  };
}
