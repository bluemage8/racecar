/* game.js - 极速狂飙：第一视角三圈竞速网页赛车。
 *
 * three.js 真 3D 渲染（web/lib/three.min.js r128 自托管），与 server.py（默认 8765）配合使用。
 * 赛道几何由手绘折线（mapWP）生成真实 3D 中心线，小地图 = 几何投影（渲染形状与地图一致）。
 * 结构（分节）：
 * 1. 常量与配置
 * 2. 数据/随机工具   3. 赛道 SegmentTrack（mapWP → 平滑闭合几何 + 每段弯度）
 * 4. 车辆（玩家 lane 物理 + AI 车） 5. AI 驾驶（限速 + 变道避让）
 * 6. 音效 AudioFX（WebAudio 程序化） 7. 输入（键盘 + 触屏）
 * 8. 素材加载（车尾/侧视装饰 + 程序化兜底）
 * 9. three.js 真 3D 渲染（天空/远山/路面网格/billboard 精灵/相机跟随）+ 小地图
 * 10. 屏幕速度线（2D 覆盖层）
 * 11. 比赛控制 Race   12. HUD / 屏幕 / 排行榜
 * 13. 主循环与启动。
 *
 * 纯逻辑类（SegmentTrack/PlayerCar/AICar/Race）不触碰 DOM/THREE，文件导出给 node 测试。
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

/* ─── 中心线几何工具：手绘折线 → 平滑闭合 3D 赛道 ─── */

/** 闭环 Catmull-Rom 加密（每跨 K 点）。*/
function _catmullDense(WP, K) {
  const m = WP.length;
  const cr = (a, b, c, d, t) => {
    const t2 = t * t, t3 = t2 * t;
    return 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
  };
  const dense = [];
  for (let i = 0; i < m; i++) {
    const p0 = WP[(i - 1 + m) % m], p1 = WP[i], p2 = WP[(i + 1) % m], p3 = WP[(i + 2) % m];
    for (let k = 0; k < K; k++) {
      const t = k / K;
      dense.push({ x: cr(p0[0], p1[0], p2[0], p3[0], t), z: cr(p0[1], p1[1], p2[1], p3[1], t) });
    }
  }
  return dense;
}

/** 闭环拉普拉斯平滑（±w 邻域Stencil均值，原地）。手绘折线的急尖角弯半径
 * 小于可驾驶下限，逐遍开弯直到最急弯曲率达标。*/
function _smoothClosed(dense, w, alpha) {
  const n = dense.length;
  const src = dense.map(p => ({ x: p.x, z: p.z }));
  for (let i = 0; i < n; i++) {
    let sx = 0, sz = 0;
    for (let k = -w; k <= w; k++) {
      const q = src[(i + k + n) % n];
      sx += q.x; sz += q.z;
    }
    const cnt = 2 * w + 1;
    dense[i].x = src[i].x * (1 - alpha) + (sx / cnt) * alpha;
    dense[i].z = src[i].z * (1 - alpha) + (sz / cnt) * alpha;
  }
}

/** 闭环折线总弧长。*/
function _arcClosed(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += Math.hypot(b.x - a.x, b.z - a.z);
  }
  return s;
}

/** 按弧长均匀重采样闭环折线为 N+1 点（pts[N]=pts[0]，精确闭合）。*/
function _resampleClosed(dense, N) {
  const dn = dense.length;
  const cum = new Float64Array(dn + 1);
  for (let i = 0; i < dn; i++) {
    const a = dense[i], b = dense[(i + 1) % dn];
    cum[i + 1] = cum[i] + Math.hypot(b.x - a.x, b.z - a.z);
  }
  const total = cum[dn];
  const pts = [];
  let j = 0;
  for (let i = 0; i < N; i++) {
    const target = (i / N) * total;
    while (j < dn - 1 && cum[j + 1] < target) j++;
    const segLen = (cum[j + 1] - cum[j]) || 1;
    const f = (target - cum[j]) / segLen;
    const a = dense[j], b = dense[(j + 1) % dn];
    pts.push({ x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, h: 0 });
  }
  pts.push({ x: pts[0].x, z: pts[0].z, h: 0 });
  return pts;
}

/** 边界朝向（中心差分）+ 每段 curve（Δ朝向/DTHETA，与配方时代同口径）。*/
function _headingsAndCurves(pts, N) {
  const wrapA = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
  const HB = new Float64Array(N + 1);
  for (let i = 0; i <= N; i++) {
    const a = pts[(i - 1 + N) % N], b = pts[(i + 1) % N];
    HB[i] = Math.atan2(b.z - a.z, b.x - a.x);
  }
  for (let i = 0; i <= N; i++) pts[i].h = HB[i];
  const curves = new Float64Array(N);
  for (let i = 0; i < N; i++) curves[i] = wrapA(HB[(i + 1) % N] - HB[i]) / DTHETA;
  return curves;
}

/**
 * 手绘折线 → 真 3D 中心线：
 * 1. Catmull-Rom 闭环加密 → 2. 无条件 3 遍平滑去样条微弯 →
 * 3. 自适应开弯（最急弯 curve ≤ 7，急弯下限与配方时代一致）→
 * 4. 缩放到 targetN×SEG_LEN（保持各赛道长度/段数与配方时代一致，圈速可比）。
 */
function buildCenterline(mapWP, targetN) {
  const dense = _catmullDense(mapWP, 24);
  for (let i = 0; i < 3; i++) _smoothClosed(dense, 6, 0.5);
  let pts = _resampleClosed(dense, targetN);
  let curves = _headingsAndCurves(pts, targetN);
  let maxC = 0;
  for (let i = 0; i < targetN; i++) maxC = Math.max(maxC, Math.abs(curves[i]));
  for (let iter = 0; iter < 30 && maxC > 7.0; iter++) {
    _smoothClosed(dense, 6, 0.5);
    pts = _resampleClosed(dense, targetN);
    curves = _headingsAndCurves(pts, targetN);
    maxC = 0;
    for (let i = 0; i < targetN; i++) maxC = Math.max(maxC, Math.abs(curves[i]));
  }
  // 世界缩放：总弧长 = targetN × SEG_LEN
  const s = (targetN * SEG_LEN) / _arcClosed(dense);
  for (const p of pts) { p.x *= s; p.z *= s; }
  return { pts, curves, maxCurve: maxC };
}

class SegmentTrack {
  constructor(recipe, mapWP) {
    this.mapWP = mapWP || TRACKS[0].mapWP;   // 缺省用第一条赛道的（兼容旧调用/测试）
    // 目标段数按配方累计（straight len / curve enter+hold+leave）——
    // 几何形状改由 mapWP 生成，但各赛道段数/总长与配方时代保持一致
    let targetN = 0;
    for (const r of recipe) {
      targetN += r.cmd === 'straight' ? r.len : r.enter + r.hold + r.leave;
    }
    this.lastY = 0;
    const geo = buildCenterline(this.mapWP, targetN);
    this.pts = geo.pts;                      // N+1 边界点 {x, z, h}（世界坐标，闭合）
    this.segments = [];
    for (let i = 0; i < targetN; i++) {
      this.segments.push({
        index: i,
        curve: geo.curves[i],
        p1: { world: { x: 0, y: 0, z: i * SEG_LEN }, camera: {}, screen: {} },
        p2: { world: { x: 0, y: 0, z: (i + 1) * SEG_LEN }, camera: {}, screen: {} },
        sprites: [],
        cars: [],
        mapX: geo.pts[i].x,   // 小地图 2D 坐标 = 真实几何投影（渲染形状与地图一致）
        mapY: geo.pts[i].z,
      });
    }
    this.n = targetN;
    this.length = targetN * SEG_LEN;
    this.closeGap = 0;   // 闭合 by construction（重采样首尾相接）
  }

  /**
   * 沿路位置 + 横向偏移 → 世界坐标（供 3D 渲染：相机/精灵摆放）。
   * laneX 单位 = 路半宽（±1 路缘），与 playerX/AI offset 同口径。
   */
  worldAt(z, laneX) {
    const L = this.length;
    z = ((z % L) + L) % L;
    const i = Math.floor(z / SEG_LEN) % this.n;
    const f = (z - i * SEG_LEN) / SEG_LEN;
    const a = this.pts[i], b = this.pts[i + 1];
    const x = a.x + (b.x - a.x) * f;
    const zz = a.z + (b.z - a.z) * f;
    let dh = b.h - a.h;
    while (dh > Math.PI) dh -= 2 * Math.PI;
    while (dh < -Math.PI) dh += 2 * Math.PI;
    const h = a.h + dh * f;
    const rx = -Math.sin(h), rz = Math.cos(h);   // 行进方向右手侧
    return { x: x + rx * laneX * ROAD_WIDTH, z: zz + rz * laneX * ROAD_WIDTH, h, rx, rz };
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

  // 走线：弯道切内侧（curve 正=右弯，内侧 offset 为正），直道回中。
  // 逐段 curve 是台阶函数——用前后段加权平均平滑（否则走线逐段折线化）
  const seg = track.findSegment(absZOf(car));
  const n = track.n;
  let cSum = 0;
  for (let k = -6; k <= 12; k++) cSum += track.segments[(seg.index + k + n) % n].curve;
  let offsetTarget = clamp((cSum / 19) * 0.14, -0.55, 0.55);

  // 前方障碍（玩家或其他 AI）：限速 + 让线。
  // 让线迟滞：进入带宽 0.52，退出带宽 0.64——防边界抖动造成的蛇形摆振
  const myZ = absZOf(car);
  const myOff = car.z != null ? car.offset : car.playerX;
  const avoiding = !!car._avoid;
  let avoidingNow = false;
  for (const o of others) {
    if (o === car) continue;
    let dz = absZOf(o) - myZ;
    // 环形赛道：取前方最近距离
    if (dz < -track.length / 2) dz += track.length;
    if (dz > track.length / 2) dz -= track.length;
    if (dz > 0 && dz < 1400) {
      const oOff = o.z != null ? o.offset : o.playerX;
      const band = avoiding ? 0.64 : 0.52;
      if (Math.abs(oOff - myOff) < band) {
        avoidingNow = true;
        vTarget = Math.min(vTarget, (o.speed || 0) * 0.92);
        // 让到障碍另一侧走线（障碍序号奇偶定侧，避免高频抖动；沿用俯视版经验）
        const side = (others.indexOf(o) % 2) ? 1 : -1;
        offsetTarget = clamp(oOff + side * 0.85, -0.8, 0.8);
      }
    }
  }
  car._avoid = avoidingNow;
  return { vTarget, offsetTarget };
}

/** AI 车/玩家代驾共用的推进（lane 车直接朝目标收敛，不吃 input 结构）。*/
function driveLaneCar(car, track, others, speedFactor, dt) {
  const { vTarget, offsetTarget } = computeAI(car, track, others, speedFactor, true);
  // 目标低通 + 指数趋近：目标台阶经 2.2/s 低通，offset 以 1.6/s 指数逼近
  // （速度∝距离连续衰减——限幅器 bang-bang 翻转会造成 22/s² 横向加速度尖峰）
  if (car._offTgt === undefined) car._offTgt = car.offset;
  car._offTgt += clamp(offsetTarget - car._offTgt, -2.2 * dt, 2.2 * dt);
  const acc = ACCEL * car.def.accMul;
  const brk = BRAKE;
  if (car.speed < vTarget) car.speed = Math.min(vTarget, car.speed + acc * dt);
  else car.speed = Math.max(vTarget, car.speed - brk * 0.8 * dt);
  car.offset += (car._offTgt - car.offset) * Math.min(1, 1.6 * dt);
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

  /** 碰撞闷响 + 噪声碎裂（kind: 'car' 金属频段 | 'tree' 枝叶沙沙）。*/
  thud(intensity, kind) {
    if (!this.ctx || this.muted) return;
    const t = this.ctx.currentTime;
    // 低频冲击（body-through-the-seat 闷响）
    const o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(110 + intensity * 40, t);
    o.frequency.exponentialRampToValueAtTime(36, t + 0.16);
    g.gain.setValueAtTime(Math.min(0.5, 0.1 + intensity * 0.32), t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
    o.connect(g); g.connect(this.master);
    o.start(t); o.stop(t + 0.24);
    // 噪声碎裂：指数衰减白噪过带通（车=低闷金属 / 树=高频沙沙）
    const dur = kind === 'tree' ? 0.34 : 0.22;
    const buf = this.ctx.createBuffer(1, Math.ceil(this.ctx.sampleRate * dur), this.ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) {
      const k = 1 - i / d.length;
      d[i] = (Math.random() * 2 - 1) * k * k;
    }
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = kind === 'tree' ? 1500 : 750;
    bp.Q.value = 0.8;
    const ng = this.ctx.createGain();
    ng.gain.value = Math.min(0.5, 0.12 + intensity * 0.36);
    src.connect(bp); bp.connect(ng); ng.connect(this.master);
    src.start(t);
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


/* ══════════════════ 8. 程序化 3D 素材（three.js 生成，无位图依赖） ══════════════════
 * 装饰（树/灌木/岩）与赛车全部由基本体拼装 + 顶点色合并成单网格：
 * - 装饰在 buildScene 里用 InstancedMesh 实例化（每类 1 个 draw call）
 * - AI 车每色一个合并网格（1 draw call/车），任意视角正确——后视镜/侧方/
 *   被超车全部真实，2D billboard 的"烘焙视角"问题从根上消失
 * - 选车卡片与后视镜用离屏渲染的 3D 快照（front 3/4 视 + rear 正后方）
 * 几何每场重建（拼装成本可忽略），避免跨场次缓存与 disposeScene 冲突。
 */

/** 部件 → 单个顶点色网格（平直法线，低多边形风）。
 * parts: [{ geo, color, pos, rot(欧拉)|dir(方向向量，圆柱类用), scale,
 *          vary(顶点色抖动), warp(顶点径向扰动) }] */
function mergeParts(parts) {
  const pos = [], col = [];
  const v = new THREE.Vector3();
  const c = new THREE.Color();
  const m = new THREE.Matrix4();
  const up = new THREE.Vector3(0, 1, 0);
  for (const p of parts) {
    const g = p.geo.index ? p.geo.toNonIndexed() : p.geo;
    const pa = g.attributes.position;
    const q = p.dir
      ? new THREE.Quaternion().setFromUnitVectors(up,
          new THREE.Vector3(p.dir[0], p.dir[1], p.dir[2]).normalize())
      : new THREE.Quaternion().setFromEuler(new THREE.Euler(
          p.rot ? p.rot[0] : 0, p.rot ? p.rot[1] : 0, p.rot ? p.rot[2] : 0));
    m.compose(
      new THREE.Vector3(p.pos ? p.pos[0] : 0, p.pos ? p.pos[1] : 0, p.pos ? p.pos[2] : 0),
      q,
      new THREE.Vector3(p.scale ? p.scale[0] : 1, p.scale ? p.scale[1] : 1, p.scale ? p.scale[2] : 1));
    c.set(p.color);
    const rnd = mulberry32(((p.color & 0xffffff) * 2654435761 >>> 0) + pa.count);
    for (let i = 0; i < pa.count; i++) {
      v.fromBufferAttribute(pa, i);
      if (p.warp) v.multiplyScalar(1 + (rnd() - 0.5) * p.warp);
      v.applyMatrix4(m);
      pos.push(v.x, v.y, v.z);
      const t = p.vary ? 1 + (rnd() - 0.5) * p.vary : 1;
      col.push(Math.min(1, c.r * t), Math.min(1, c.g * t), Math.min(1, c.b * t));
    }
    g.dispose();
    p.geo.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  out.computeVertexNormals();
  return out;
}

/** 单位尺寸装饰网格（宽≈1、底 y=0；实例化时按 sp.size 缩放）。*/
function buildSceneryGeos() {
  const treeOf = (c1, c2) => mergeParts([
    { geo: new THREE.CylinderGeometry(0.05, 0.08, 0.62, 6), color: 0x6f4d33, pos: [0, 0.31, 0], vary: 0.14 },
    { geo: new THREE.IcosahedronGeometry(0.48, 1), color: c1, pos: [0, 0.95, 0], vary: 0.26, warp: 0.18 },
    { geo: new THREE.IcosahedronGeometry(0.34, 1), color: c2, pos: [0.06, 1.34, 0], vary: 0.26, warp: 0.18 },
  ]);
  return {
    tree: treeOf(0x4e8f3a, 0x448235),        // 常绿
    treeYg: treeOf(0x8a9a3a, 0x77872e),      // 黄绿
    treeAu: treeOf(0xc27a35, 0xa8552a),      // 秋色（落日下的暖树）
    bush: mergeParts([
      { geo: new THREE.IcosahedronGeometry(0.30, 1), color: 0x478a38, pos: [0, 0.26, 0], vary: 0.24, warp: 0.2 },
      { geo: new THREE.IcosahedronGeometry(0.24, 1), color: 0x3f7d31, pos: [0.26, 0.2, 0.08], vary: 0.24, warp: 0.2 },
      { geo: new THREE.IcosahedronGeometry(0.2, 1), color: 0x52963e, pos: [-0.24, 0.17, -0.06], vary: 0.24, warp: 0.2 },
      { geo: new THREE.IcosahedronGeometry(0.035, 0), color: 0xe2c94d, pos: [0.18, 0.42, 0.12] },
      { geo: new THREE.IcosahedronGeometry(0.03, 0), color: 0xe2654d, pos: [-0.2, 0.36, -0.1] },
    ]),
    rock: mergeParts([
      { geo: new THREE.IcosahedronGeometry(0.42, 1), color: 0x96887e, pos: [0, 0.24, 0], scale: [1, 0.72, 0.9], vary: 0.16, warp: 0.3 },
      { geo: new THREE.IcosahedronGeometry(0.2, 1), color: 0x857a70, pos: [0.3, 0.1, 0.18], scale: [1, 0.6, 1], vary: 0.16, warp: 0.3 },
      { geo: new THREE.IcosahedronGeometry(0.16, 1), color: 0x53743a, pos: [-0.18, 0.3, -0.08], scale: [1, 0.45, 1], vary: 0.2 },
    ]),
  };
}

/** ── Ferrari 458 GLB 原型（three.js r128 官方示例素材，DRACO 压缩）──
 * 原型：长 4.534 / 宽 2.257 / 高 1.236（米），Y-up、车头朝 −Z、底 y=0。
 * ×460 → 长 2086 / 宽 1038：宽度正好贴齐玩家-AI 碰撞横向阈值 0.46 半路宽。
 * 加载失败（file:// 打开 / 缺文件）→ proceduralCarMesh 程序化兜底。 */
const CAR_SCALE = 460;

/** 顶点聚类简化：位置量化到网格焊接、丢退化三角形（法线/颜色随代表顶点保留）。
 * 游戏视距下 4.7cm 级刻度不可见，面数可砍 60-75%。col 可空。*/
function decimateCluster(pos, nor, col, idx, gridN) {
  let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    if (pos[i] < mnx) mnx = pos[i]; if (pos[i] > mxx) mxx = pos[i];
    if (pos[i + 1] < mny) mny = pos[i + 1]; if (pos[i + 1] > mxy) mxy = pos[i + 1];
    if (pos[i + 2] < mnz) mnz = pos[i + 2]; if (pos[i + 2] > mxz) mxz = pos[i + 2];
  }
  const cell = (Math.max(mxx - mnx, mxy - mny, mxz - mnz) || 1) / gridN;
  const map = new Map();
  const np = [], nn = [], nc = [];
  const remap = new Int32Array(pos.length / 3);
  for (let v = 0; v < pos.length / 3; v++) {
    const key = Math.round((pos[v * 3] - mnx) / cell) * 1048576 +
      Math.round((pos[v * 3 + 1] - mny) / cell) * 1024 +
      Math.round((pos[v * 3 + 2] - mnz) / cell);
    let ni = map.get(key);
    if (ni === undefined) {
      ni = np.length / 3;
      map.set(key, ni);
      np.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
      nn.push(nor[v * 3], nor[v * 3 + 1], nor[v * 3 + 2]);
      if (col) nc.push(col[v * 3], col[v * 3 + 1], col[v * 3 + 2]);
    }
    remap[v] = ni;
  }
  const out = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = remap[idx[t]], b = remap[idx[t + 1]], c = remap[idx[t + 2]];
    if (a !== b && b !== c && a !== c) out.push(a, b, c);
  }
  return { pos: new Float32Array(np), nor: new Float32Array(nn),
           col: col ? new Float32Array(nc) : null, idx: new Uint32Array(out) };
}

/** GLB → 游戏 LOD：跳过内饰/制动件（透过深色玻璃不可见，省 40% 面数），
 * 漆面/杂件/四轮分别烘焙合并 + 聚类简化。结果跨场次缓存（keep 防 dispose）。*/
const _LOD_SKIP = /interior|steering|carpet|leather|brake|nuts|centre|wipers|grills|leds/i;
const _WHEEL_NODES = ['wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr'];
let _carLOD = null;

function bakeCarLOD(proto) {
  proto.updateMatrixWorld(true);
  const rootInv = new THREE.Matrix4().copy(proto.matrixWorld).invert();
  const mk = () => ({ p: [], n: [], c: [], i: [] });
  const paint = mk(), misc = mk(), glass = mk();
  const wheels = _WHEEL_NODES.map(() => ({ ...mk(), center: null }));
  const v = new THREE.Vector3();

  const walk = (node, skipped, wIdx) => {
    const name = node.name || '';
    const skip = skipped || _LOD_SKIP.test(name);
    let nw = wIdx;
    const wi = _WHEEL_NODES.indexOf(name);
    if (wi >= 0) {
      nw = wi;
      node.getWorldPosition(v);
      wheels[wi].center = v.clone().applyMatrix4(rootInv);   // 轮轴心（原型空间）
    }
    if (node.isMesh && !skip) {
      const mat = Array.isArray(node.material) ? node.material[0] : node.material;
      const tgt = nw >= 0 ? wheels[nw]
        : (mat && mat.name === 'Body_Color') ? paint
        : (mat && /glass/i.test(mat.name || '')) ? glass : misc;
      const g = node.geometry.clone();
      g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(rootInv, node.matrixWorld));
      const pa = g.attributes.position, na = g.attributes.normal, ia = g.index;
      const base = tgt.p.length / 3;
      const col = mat && mat.color ? mat.color : { r: 0.85, g: 0.85, b: 0.85 };
      for (let k = 0; k < pa.count; k++) {
        tgt.p.push(pa.getX(k), pa.getY(k), pa.getZ(k));
        tgt.n.push(na.getX(k), na.getY(k), na.getZ(k));
        tgt.c.push(col.r, col.g, col.b);
      }
      if (ia) for (let k = 0; k < ia.count; k++) tgt.i.push(ia.getX(k) + base);
      g.dispose();
    }
    for (const c of node.children) walk(c, skip, nw);
  };
  walk(proto, false, -1);

  const build = (b, gridN, useColor) => {
    const d = decimateCluster(new Float32Array(b.p), new Float32Array(b.n),
      useColor ? new Float32Array(b.c) : null, new Uint32Array(b.i), gridN);
    void 0;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(d.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(d.nor, 3));
    if (d.col) g.setAttribute('color', new THREE.Float32BufferAttribute(d.col, 3));
    g.setIndex(new THREE.Uint32BufferAttribute(d.idx, 1));
    if (b.center) {
      g.translate(-b.center.x, -b.center.y, -b.center.z);
      g.userData.center = b.center;
    }
    g.userData.keep = true;   // 跨场次缓存，disposeScene 跳过
    return g;
  };

  const paintGeoTmp = build(paint, 132, false);
  // 车漆两色渐变顶点色：底裙 0.72 → 车身上部 1.0（接地感，材质需 vertexColors）
  {
    const pa = paintGeoTmp.attributes.position;
    const cols = new Float32Array(pa.count * 3);
    for (let k = 0; k < pa.count; k++) {
      const t2 = Math.max(0, Math.min(1, (pa.getY(k) - 0.16) / 0.42));
      const b = 0.72 + 0.28 * t2;
      cols[k * 3] = cols[k * 3 + 1] = cols[k * 3 + 2] = b;
    }
    paintGeoTmp.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  }
  return {
    paintGeo: paintGeoTmp,
    glassGeo: build(glass, 96, true),
    miscGeo: build(misc, 88, true),
    wheelGeos: wheels.map(w => build(w, 44, true)),
    miscMat: (() => {
      const m = new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.55, roughness: 0.5, envMapIntensity: 1.15 });
      m.userData.keep = true;
      return m;
    })(),
  };
}
/** 程序化兜底赛车（世界坐标；鼻锥 +Z、底 y=0；单网格顶点色）。*/
function proceduralCarMesh(def) {
  const shade = f => '#' + new THREE.Color(def.color).multiplyScalar(f).getHexString();
  const dark = shade(0.55);
  const carbon = '#17191d';
  const silver = '#b9bec6';
  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const cyl = (r, l, s = 10) => new THREE.CylinderGeometry(r, r, l, s);
  const arm = (x1, y1, z1, x2, y2, z2, r = 15) => {
    const a = [x1, y1, z1], b = [x2, y2, z2];
    const L = Math.hypot(x2 - x1, y2 - y1, z2 - z1);
    return { geo: cyl(r, L, 6), color: carbon, pos: [(x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2],
             dir: [x2 - x1, y2 - y1, z2 - z1] };
  };
  const P = [
    { geo: box(1120, 36, 2500), color: carbon, pos: [0, 88, 100] },
    { geo: box(520, 170, 1500), color: def.color, pos: [0, 262, 100] },
    { geo: box(430, 120, 400), color: def.color, pos: [0, 350, -260] },
    { geo: box(380, 30, 520), color: carbon, pos: [0, 352, -40] },
    { geo: new THREE.SphereGeometry(105, 12, 10), color: 0xf2f4f6, pos: [0, 420, -70], scale: [1, 0.95, 1.15] },
    { geo: box(120, 55, 30), color: '#1a1d24', pos: [0, 425, 25] },
    { geo: new THREE.TorusGeometry(150, 20, 6, 12, Math.PI), color: carbon, pos: [0, 445, -50] },
    arm(0, 340, 170, 0, 545, -20, 17),
    { geo: box(330, 120, 620), color: def.color, pos: [0, 295, 810] },
    { geo: box(230, 92, 430), color: def.color, pos: [0, 282, 1180] },
    { geo: box(150, 62, 230), color: dark, pos: [0, 272, 1470] },
    { geo: box(1030, 28, 270), color: carbon, pos: [0, 108, 1580] },
    { geo: box(920, 18, 190), color: dark, pos: [0, 150, 1500], rot: [-0.14, 0, 0] },
    { geo: box(34, 150, 280), color: def.color, pos: [512, 168, 1560] },
    { geo: box(34, 150, 280), color: def.color, pos: [-512, 168, 1560] },
    { geo: box(310, 165, 980), color: def.color, pos: [365, 245, -70] },
    { geo: box(310, 165, 980), color: def.color, pos: [-365, 245, -70] },
    { geo: box(300, 100, 36), color: carbon, pos: [365, 265, 430] },
    { geo: box(300, 100, 36), color: carbon, pos: [-365, 265, 430] },
    { geo: box(290, 26, 900), color: dark, pos: [360, 340, -90], rot: [0.14, 0, 0] },
    { geo: box(290, 26, 900), color: dark, pos: [-360, 340, -90], rot: [0.14, 0, 0] },
    { geo: box(400, 270, 760), color: def.color, pos: [0, 380, -470] },
    { geo: box(300, 210, 480), color: def.color, pos: [0, 350, -830] },
    { geo: box(215, 170, 240), color: carbon, pos: [0, 585, -370] },
    { geo: box(26, 200, 640), color: dark, pos: [0, 600, -700] },
    { geo: box(1080, 38, 310), color: carbon, pos: [0, 690, -1130], rot: [0.10, 0, 0] },
    { geo: box(1040, 24, 210), color: dark, pos: [0, 748, -1175], rot: [0.20, 0, 0] },
    { geo: box(38, 290, 370), color: def.color, pos: [528, 600, -1130] },
    { geo: box(38, 290, 370), color: def.color, pos: [-528, 600, -1130] },
    { geo: box(42, 300, 42), color: carbon, pos: [160, 520, -1080] },
    { geo: box(42, 300, 42), color: carbon, pos: [-160, 520, -1080] },
    { geo: box(880, 90, 210), color: carbon, pos: [0, 150, -1240], rot: [0.28, 0, 0] },
  ];
  for (const w of [[560, 790, 165, 145], [-560, 790, 165, 145], [585, -715, 190, 170], [-585, -715, 190, 170]]) {
    const [x, z, r, tw] = w;
    P.push({ geo: cyl(r, tw, 16), color: 0x15181c, pos: [x, r, z], rot: [0, 0, Math.PI / 2] });
    P.push({ geo: cyl(r * 0.56, tw + 10, 12), color: silver, pos: [x, r, z], rot: [0, 0, Math.PI / 2] });
    const s = Math.sign(x), front = z > 0;
    P.push(arm(s * 250, 350, z + (front ? 70 : -65), s * (Math.abs(x) - 20), front ? 195 : 220, z + (front ? 20 : -15)));
    P.push(arm(s * 250, 200, z + (front ? 90 : -85), s * (Math.abs(x) - 20), 130, z + (front ? 40 : -35)));
  }
  return new THREE.Mesh(mergeParts(P), new THREE.MeshPhongMaterial({
    vertexColors: true, shininess: 42, specular: new THREE.Color(0x3a3f46) }));
}

/** 赛车模型（GLB 优先，程序化兜底）。返回 Group/Mesh：
 * 车头统一朝 +Z、底 y=0；userData.wheels = 可旋转轮组。*/
/** 尾灯辉光贴图（径向渐变，程序化，模块级缓存）。*/
let _glowTex = null;
function glowTexture() {
  if (_glowTex) return _glowTex;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.35, 'rgba(255,230,210,0.75)');
  gr.addColorStop(1, 'rgba(255,120,80,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  _glowTex = new THREE.CanvasTexture(c);
  return _glowTex;
}

function carModelMesh(def) {
  if (!_carLOD) return proceduralCarMesh(def);
  const g = new THREE.Group();
  // 漆面（每车独立材质着色；金属漆 0.62 + 清漆 1.0，底裙两色顶点渐变）
  g.add(new THREE.Mesh(_carLOD.paintGeo, new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(def.color), metalness: 0.62, roughness: 0.38,
    clearcoat: 1.0, clearcoatRoughness: 0.06, envMapIntensity: 1.35,
    vertexColors: !!_carLOD.paintGeo.attributes.color,
  })));
  if (_carLOD.glassGeo) {
    // 玻璃：不透明深色高光（内饰已从 LOD 裁掉，透明会看穿车身）
    g.add(new THREE.Mesh(_carLOD.glassGeo, new THREE.MeshPhysicalMaterial({
      color: 0x10141b, metalness: 0.1, roughness: 0.06,
      clearcoat: 1.0, envMapIntensity: 1.6, vertexColors: false,
    })));
  }
  g.add(new THREE.Mesh(_carLOD.miscGeo, _carLOD.miscMat));
  // 轮组：几何已平移到轴心（userData.center），mesh 定位回轴心后 rotation.x 即绕轴滚动
  const wheels = [];
  for (const wg of _carLOD.wheelGeos) {
    const c = wg.userData.center;
    const wm = new THREE.Mesh(wg, _carLOD.miscMat);
    wm.position.set(c.x, c.y, c.z);
    wheels.push(wm);
    g.add(wm);
  }
  // 原型车头朝 −Z → 内层旋转 π 对齐赛道 yaw 公式；×460 到世界尺寸
  const inner = new THREE.Group();
  inner.rotation.y = Math.PI;
  inner.scale.setScalar(CAR_SCALE);
  // 车身组放进翻转层，轮组轴心也随层变换（几何中心即局部原点）
  const bodyG = new THREE.Group();
  bodyG.add(...g.children);
  // 尾灯辉光（原型空间：车尾 +Z，黄昏常亮 + 刹车增强；渲染层调亮度）
  const glows = [];
  for (const lx of [-0.72, 0.72]) {
    const sm = new THREE.SpriteMaterial({
      map: glowTexture(), color: 0xff2a1a, transparent: true, opacity: 0.5,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const sp = new THREE.Sprite(sm);
    sp.position.set(lx, 0.56, 2.16);
    sp.scale.set(0.5, 0.34, 1);
    bodyG.add(sp);
    glows.push(sm);
  }
  inner.add(bodyG);
  g.add(inner);
  g.userData.wheels = wheels;
  g.userData.glowMats = glows;
  return g;
}

/** 程序化环境贴图（PMREM）：黄昏渐变球 + 太阳亮斑 + 地面。
 * 供车漆 MeshPhysicalMaterial 反射用（每渲染器一份，不能跨上下文共享）。*/
function buildEnvMap(renderer) {
  const pm = new THREE.PMREMGenerator(renderer);
  const s = new THREE.Scene();
  const skyGeo = new THREE.SphereGeometry(50, 24, 16);
  const cols = [];
  const pos = skyGeo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i) / 50;
    const u = k => _rgbToUnit(k);
    const c = y >= 0.26 ? _mixUnit(u(SKY_MID_RGB), u(SKY_ZENITH_RGB), Math.min(1, (y - 0.26) / 0.74))
      : y >= 0.07 ? _mixUnit(u(SKY_BAND_RGB), u(SKY_MID_RGB), (y - 0.07) / 0.19)
      : _mixUnit(u(SKY_FOG_RGB), u(SKY_BAND_RGB), y / 0.07);
    cols.push(c[0], c[1], c[2]);
  }
  skyGeo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  s.add(new THREE.Mesh(skyGeo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
  const sun = new THREE.Mesh(new THREE.SphereGeometry(9, 12, 8), new THREE.MeshBasicMaterial({ color: 0xfff6dc }));
  sun.position.set(-22, 14, 18);
  s.add(sun);
  // 棚拍灯带 ×3（HDR 亮度 >1）：车漆清漆层反射出锐利高光条纹的关键
  const strip = (w, h, x, y, z, it) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({
      color: new THREE.Color(it, it * 0.98, it * 0.92) }));
    m.position.set(x, y, z);
    m.lookAt(0, 6, 0);
    s.add(m);
  };
  strip(34, 6, -20, 22, 10, 3.6);
  strip(34, 6, 22, 18, -12, 3.2);
  strip(26, 5, 2, 24, -22, 2.8);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshBasicMaterial({ color: 0x6a7a55 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -6;
  s.add(ground);
  const env = pm.fromScene(s, 0.04).texture;
  pm.dispose();
  return env;
}

/** 离屏渲染 6 色 { front 3/4 视, rear 正后方 } 快照（选车卡片 + 后视镜）。*/
function renderCarViews() {
  const views = {};
  const cv = document.createElement('canvas');
  cv.width = cv.height = 256;
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas: cv, alpha: true, antialias: true, preserveDrawingBuffer: true });
  } catch (e) { return views; }   // WebGL 不可用：卡片/后视镜留空（游戏照常可玩）
  renderer.setSize(256, 256, false);
  const scene = new THREE.Scene();
  scene.environment = buildEnvMap(renderer);
  scene.add(new THREE.HemisphereLight(0xfff3da, 0x5a6b4d, 0.9));
  const dl = new THREE.DirectionalLight(0xffd9a8, 0.8);
  dl.position.set(-0.5, 1, 0.4);
  scene.add(dl);
  const cam = new THREE.PerspectiveCamera(34, 1, 50, 20000);
  const snap = (dx, dy, dz) => {
    const d = Math.hypot(dx, dy, dz);
    const dist = 3900;
    cam.position.set(dx / d * dist, dy / d * dist, dz / d * dist);
    cam.lookAt(0, 270, 0);
    renderer.render(scene, cam);
    const out = document.createElement('canvas');
    out.width = out.height = 256;
    out.getContext('2d').drawImage(cv, 0, 0);
    return out;
  };
  for (const d of CAR_DEFS) {
    const model = carModelMesh(d);
    scene.add(model);
    views[d.key] = { front: snap(0.72, 0.5, 0.85), rear: snap(0, 0.28, -1) };
    scene.remove(model);
    model.traverse(o => {
      if (o.isMesh) {
        o.geometry.dispose();
        for (const m of (Array.isArray(o.material) ? o.material : [o.material])) m.dispose();
      }
    });
  }
  renderer.dispose();
  renderer.forceContextLoss();
  return views;
}

/** 素材就绪入口：车 LOD 数据文件（assets/models/car-lod.js，<script> 同步
 * 加载——file:// 直开也兼容，无 fetch/CORS/DRACO）→ 失败走程序化兜底。*/
async function loadAssets() {
  try {
    const D = window.__CAR_LOD_DATA;
    if (!D || !D.paint) throw new Error('LOD 数据缺失');
    const dec = b64 => {
      const bin = atob(b64), u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return u8.buffer;
    };
    const geo = d => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(dec(d.p)), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(dec(d.n)), 3));
      if (d.c) g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(dec(d.c)), 3));
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(dec(d.i)), 1));
      if (d.center) g.userData.center = new THREE.Vector3(d.center[0], d.center[1], d.center[2]);
      g.userData.keep = true;   // 跨场次缓存，disposeScene 跳过
      return g;
    };
    _carLOD = {
      paintGeo: geo(D.paint),
      glassGeo: D.glass ? geo(D.glass) : null,
      miscGeo: geo(D.misc),
      wheelGeos: D.wheels.map(geo),
      miscMat: (() => {
        const m = new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.55, roughness: 0.5, envMapIntensity: 1.15 });
        m.userData.keep = true;
        return m;
      })(),
    };
    const tri = g => g.index.count / 3;
    window.__carLODStats = {
      paint: tri(_carLOD.paintGeo), misc: tri(_carLOD.miscGeo),
      wheels: _carLOD.wheelGeos.map(tri),
      total: tri(_carLOD.paintGeo) + tri(_carLOD.miscGeo) + _carLOD.wheelGeos.reduce((s, w) => s + tri(w), 0),
    };
    void window.__carLODStats.glass;
    window.__carProtoLoaded = true;   // E2E 可查：LOD 数据路径生效（非程序化兜底）
  } catch (e) { _carLOD = null; window.__carProtoLoaded = false; }   // 数据文件缺失/损坏 → 程序化兜底
  return { carViews: renderCarViews() };
}

/* ══════════════════════════ 9. three.js 真 3D 渲染 ══════════════════════════ */

// 浓艳黄昏调色板：地平线落日橙 → 桃红带 → 靛蓝 → 深蓝天顶
const SKY_FOG_RGB = [255, 150, 82];   // 雾色/地平线落日橙（远景全部融进晚霞）
const SKY_BAND_RGB = [235, 98, 122];  // 落日桃红带（地平线上方第一层）
const SKY_MID_RGB = [58, 84, 156];    // 靛蓝中层
const SKY_ZENITH_RGB = [8, 18, 44];   // 天顶深蓝
const GRASS_COLOR = 0x3f8033;
// 路面分层 y（避免深度冲突，间隔对 2200 半宽尺度不可见）
const Y_ROAD = 0, Y_RUMBLE = 3, Y_DASH = 6, Y_START = 9, Y_SHADOW = 12, Y_GRASS = -8;

/** 已加载 Image/canvas → THREE 贴图（WeakMap 缓存，跨场次复用不 dispose）。
 * NPOT 尺寸（车尾 512×280-330）不能 mipmap，minFilter 必须线性。*/
const _texCache = new WeakMap();
function threeTex(img) {
  let t = _texCache.get(img);
  if (!t) {
    t = new THREE.Texture(img);
    t.needsUpdate = true;
    t.minFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    _texCache.set(img, t);
  }
  return t;
}

function _rgbToUnit(c) { return [c[0] / 255, c[1] / 255, c[2] / 255]; }
function _mixUnit(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }

/**
 * three.js 渲染器：真透视相机 + 静态赛道网格 + billboard 精灵。
 * 场景每场比赛重建（buildScene 静态世界 → buildCars AI 车精灵 →
 * updateFrame 每帧跟随）。全部 MeshBasicMaterial（无光照，街机平涂风），
 * 距离雾与地平线暖色一致，远景无缝融入天色。
 */
class Renderer3D {
  constructor(canvas) {
    this.ok = false;
    // 先探 GL 后端：软件渲染（VM/无 GPU）下 MSAA 与逐像素纹理采样都极贵，
    // 关 AA + 草地用纯色；硬件 GL 全开
    let software = false;
    try {
      const probe = document.createElement('canvas').getContext('webgl');
      const dbg = probe && probe.getExtension('WEBGL_debug_renderer_info');
      const r = dbg ? String(probe.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
      software = /swiftshader|software|llvmpipe|basic render/i.test(r);
    } catch (e) { /* 探测失败按硬件处理 */ }
    this.softwareGL = software;
    try {
      this.renderer = new THREE.WebGLRenderer({ canvas, antialias: !software });
      this.ok = true;
    } catch (e) { this.err = e; return; }   // WebGL 不可用 → 调用方兜底提示
    this.camera = new THREE.PerspectiveCamera(72, 1, 300, 130000);
    this.lookYaw = 0;         // 拖拽环视偏移（指针事件维护，松开弹性回正）
    this.lookPitch = 0;
    this.dragging = false;
    this.scene = null;
    this.horizon = null;      // 天空穹顶/太阳/远山组（跟随相机 x/z，无限远错觉）
    this.carSprites = [];
    this.carShadows = [];
    this.carFarSprites = [];
    this._fov = 72;
  }

  resize(w, h, dpr) {
    if (!this.ok) return;
    // 软渲染/虚拟显卡（VM）下像素比是 fill-rate 大头，封顶 1.25
    this.renderer.setPixelRatio(Math.min(dpr, 1.25));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** 每场比赛重建静态世界（天空/远山/草地/路面/路缘/车道线/装饰精灵）。*/
  buildScene(track, assets) {
    this.disposeScene();
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(SKY_FOG_RGB[0], SKY_FOG_RGB[1], SKY_FOG_RGB[2]);
    scene.fog = new THREE.Fog(new THREE.Color(SKY_FOG_RGB[0], SKY_FOG_RGB[1], SKY_FOG_RGB[2]), 10000, 84000);
    this.scene = scene;

    // ── 光照（暖金主光 + 饱和天光；Lambert 装饰/车用，路面/天空平涂不受影响）──
    scene.add(new THREE.HemisphereLight(0xffd2a8, 0x4a6a3d, 0.95));
    const dl = new THREE.DirectionalLight(0xffc27d, 0.85);
    dl.position.set(-2600, 5000, 3600);   // 与太阳方位大致一致
    scene.add(dl);
    // 车漆反射环境（PMREM，按渲染器缓存；材质释放随场景，贴图随渲染器）
    if (!this._envMap) this._envMap = buildEnvMap(this.renderer);
    scene.environment = this._envMap;

    // ── 天空穹顶 + 太阳 + 远山（地平线组，跟随相机平移） ──
    const horizon = new THREE.Group();
    this.horizon = horizon;
    scene.add(horizon);

    const skyGeo = new THREE.SphereGeometry(60000, 24, 12);
    const skyCol = [];
    const pa = skyGeo.attributes.position;
    const fogU = _rgbToUnit(SKY_FOG_RGB), bandU = _rgbToUnit(SKY_BAND_RGB),
          midU = _rgbToUnit(SKY_MID_RGB), zenU = _rgbToUnit(SKY_ZENITH_RGB);
    for (let i = 0; i < pa.count; i++) {
      const y = pa.getY(i) / 60000;
      let c;
      if (y >= 0.26) c = _mixUnit(midU, zenU, (y - 0.26) / 0.74);
      else if (y >= 0.07) c = _mixUnit(bandU, midU, (y - 0.07) / 0.19);
      else if (y >= 0) c = _mixUnit(fogU, bandU, y / 0.07);
      else c = fogU;
      skyCol.push(c[0], c[1], c[2]);
    }
    skyGeo.setAttribute('color', new THREE.Float32BufferAttribute(skyCol, 3));
    let skyMat;
    if (!this.softwareGL) {
      // 硬件 GL：渐变 + 星空烘焙进贴图（软渲染逐像素采样太贵，走顶点渐变）
      const sc = document.createElement('canvas');
      sc.width = 1024; sc.height = 512;
      const sg2 = sc.getContext('2d');
      const lin = sg2.createLinearGradient(0, 0, 0, 512);
      lin.addColorStop(0, '#08122c');       // 天顶深蓝（canvas 顶 = 球顶）
      lin.addColorStop(0.42, '#3a549c');
      lin.addColorStop(0.72, '#eb627a');
      lin.addColorStop(1, '#ff9652');       // 地平线落日橙
      sg2.fillStyle = lin;
      sg2.fillRect(0, 0, 1024, 512);
      const srnd = mulberry32(20261225);
      for (let i = 0; i < 520; i++) {       // 星空（上 60%，避开左右接缝）
        const x = 14 + srnd() * 996, y = srnd() * 300;
        const a = 0.35 + srnd() * 0.65, r2 = srnd() < 0.08 ? 1.6 : 0.9;
        sg2.fillStyle = `rgba(255,255,255,${a.toFixed(2)})`;
        sg2.beginPath(); sg2.arc(x, y, r2, 0, Math.PI * 2); sg2.fill();
      }
      const skyTex = new THREE.CanvasTexture(sc);
      skyMat = new THREE.MeshBasicMaterial({
        map: skyTex, side: THREE.BackSide, fog: false, depthWrite: false, depthTest: false,
      });
    } else {
      skyMat = new THREE.MeshBasicMaterial({
        vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false, depthTest: false,
      });
    }
    const skyMesh = new THREE.Mesh(skyGeo, skyMat);
    skyMesh.renderOrder = -10;
    horizon.add(skyMesh);

    // 太阳（低垂落日：亮核 + 两层加色光晕，程序化径向渐变贴图）
    const sunCanvas = document.createElement('canvas');
    sunCanvas.width = sunCanvas.height = 128;
    const sg = sunCanvas.getContext('2d');
    const grad = sg.createRadialGradient(64, 64, 6, 64, 64, 64);
    grad.addColorStop(0, 'rgba(255,240,210,1)');
    grad.addColorStop(0.22, 'rgba(255,200,110,0.9)');
    grad.addColorStop(1, 'rgba(255,160,80,0)');
    sg.fillStyle = grad;
    sg.fillRect(0, 0, 128, 128);
    const sunTex = threeTex(sunCanvas);
    const sun = new THREE.Sprite(new THREE.SpriteMaterial({
      map: sunTex, transparent: true, fog: false, depthWrite: false, depthTest: false,
      blending: THREE.AdditiveBlending,
    }));
    sun.scale.set(19000, 19000, 1);
    sun.position.set(Math.cos(2.35) * 56000, 4200, Math.sin(2.35) * 56000);
    sun.renderOrder = -9;
    horizon.add(sun);
    // 大范围暖色光晕（加色混合，营造整片晚霞亮区）
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: sunTex, transparent: true, fog: false, depthWrite: false, depthTest: false,
      blending: THREE.AdditiveBlending, opacity: 0.32,
    }));
    halo.scale.set(46000, 30000, 1);
    halo.position.copy(sun.position);
    halo.renderOrder = -9;
    horizon.add(halo);

    // 两层远山剪影环（正弦叠加轮廓，雾豁免 + 预混大气透视色，与旧 renderSky 同款）
    // 两层远山剪影环：紫蓝底 + 暖色山顶渐变（逆光落日氛围，顶点色）
    const mtnRing = (radius, amp, colBottom, colTop, seed) => {
      const N = 128, pos = [], col = [], idx = [];
      const noise = t => Math.sin(t) * 0.5 + Math.sin(t * 2.3 + seed * 2) * 0.3 + Math.sin(t * 4.1 + seed * 3) * 0.2;
      const cb = new THREE.Color(colBottom), ct = new THREE.Color(colTop);
      for (let i = 0; i <= N; i++) {
        const a = (i / N) * Math.PI * 2;
        const h = (0.55 + 0.45 * noise(a * 3 + seed)) * amp;
        pos.push(Math.cos(a) * radius, -300, Math.sin(a) * radius);
        pos.push(Math.cos(a) * radius, h, Math.sin(a) * radius);
        col.push(cb.r, cb.g, cb.b);
        col.push(ct.r, ct.g, ct.b);
      }
      for (let i = 0; i < N; i++) {
        const b = i * 2;
        idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      return new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, fog: false, side: THREE.DoubleSide }));
    };
    horizon.add(mtnRing(55000, 2600, 0x46386e, 0xd4704e, 1.7));   // 远山：雾感紫 + 暖顶
    horizon.add(mtnRing(46000, 3400, 0x2c2850, 0x94495a, 4.2));   // 近山：更深紫蓝

    // ── 黄昏云带（程序化软云贴图 sprite，地平线组内跟随相机） ──
    const cc = document.createElement('canvas');
    cc.width = 256; cc.height = 128;
    const cg = cc.getContext('2d');
    const crnd = mulberry32(20260101);
    for (let i = 0; i < 9; i++) {
      const x = 40 + crnd() * 176, y = 40 + crnd() * 55, r = 22 + crnd() * 34;
      const grd = cg.createRadialGradient(x, y, 2, x, y, r);
      grd.addColorStop(0, 'rgba(255,186,150,0.6)');
      grd.addColorStop(0.6, 'rgba(240,130,140,0.32)');
      grd.addColorStop(1, 'rgba(200,100,130,0)');
      cg.fillStyle = grd;
      cg.beginPath(); cg.arc(x, y, r, 0, Math.PI * 2); cg.fill();
    }
    const cloudTex = new THREE.CanvasTexture(cc);
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2 + crnd() * 0.5;
      const cs = new THREE.Sprite(new THREE.SpriteMaterial({
        map: cloudTex, transparent: true, fog: false, depthWrite: false, depthTest: false,
        opacity: 0.5 + crnd() * 0.3,
      }));
      cs.position.set(Math.cos(a) * 44000, 7000 + crnd() * 9000, Math.sin(a) * 44000);
      const w = 16000 + crnd() * 12000;
      cs.scale.set(w, w * 0.34, 1);
      cs.renderOrder = -8;
      horizon.add(cs);
    }

    // ── 草地（大平面；硬件 GL 用程序化噪声纹理，软渲染用纯色省 fill-rate） ──
    let grassMat;
    if (!this.softwareGL) {
      const gc2 = document.createElement('canvas');
      gc2.width = gc2.height = 256;
      const gg = gc2.getContext('2d');
      gg.fillStyle = '#3a7430';
      gg.fillRect(0, 0, 256, 256);
      const grand = mulberry32(777);
      for (let i = 0; i < 3200; i++) {
        const v = 0.8 + grand() * 0.4;
        gg.fillStyle = `rgb(${(56 * v) | 0},${(116 * v) | 0},${(48 * v) | 0})`;
        gg.fillRect((grand() * 256) | 0, (grand() * 256) | 0, 1 + ((grand() * 2) | 0), 1 + ((grand() * 2) | 0));
      }
      const grassTex = new THREE.CanvasTexture(gc2);
      grassTex.wrapS = grassTex.wrapT = THREE.RepeatWrapping;
      grassTex.repeat.set(110, 110);
      grassTex.anisotropy = 4;
      grassMat = new THREE.MeshBasicMaterial({ map: grassTex });
    } else {
      grassMat = new THREE.MeshBasicMaterial({ color: GRASS_COLOR });
    }
    const grass = new THREE.Mesh(
      new THREE.PlaneGeometry(260000, 260000),
      grassMat);
    grass.rotation.x = -Math.PI / 2;
    grass.position.y = Y_GRASS;
    scene.add(grass);

    // ── 路面/路缘/车道线/起点格（顶点色 ribbon，一次建好） ──
    const RW = ROAD_WIDTH, n = track.n, pts = track.pts;
    const roadPos = [], roadCol = [], roadIdx = [];
    const rumPos = [], rumCol = [], rumIdx = [];
    const dashPos = [], dashIdx = [];
    const startP = [], startI = [];
    // 边界 i 的横向偏移 o（单位=路半宽）世界坐标
    const edge = (i, o) => {
      const p = pts[i];
      return [p.x - Math.sin(p.h) * o * RW, p.z + Math.cos(p.h) * o * RW];
    };
    // 四边形：近左/近右/远左/远右，索引绕序朝上
    const quad = (P, I, nl, nr, fl, fr, y, colArr, c) => {
      const vi = P.length / 3;
      P.push(nl[0], y, nl[1], nr[0], y, nr[1], fl[0], y, fl[1], fr[0], y, fr[1]);
      if (colArr) for (let k = 0; k < 4; k++) colArr.push(c[0], c[1], c[2]);
      I.push(vi, vi + 1, vi + 2, vi + 1, vi + 3, vi + 2);
    };
    const C_ROAD = [[0.47, 0.49, 0.54], [0.39, 0.41, 0.47]];      // 略冷沥青 + 更高交替对比
    const C_RUMBLE = [[0.78, 0.25, 0.18], [0.91, 0.93, 0.94]];    // #c8402e / #e8ecef
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % (n + 1);
      const alt = Math.floor(i / 3) % 2;
      quad(roadPos, roadIdx, edge(i, -1), edge(i, 1), edge(j, -1), edge(j, 1), Y_ROAD, roadCol, C_ROAD[alt]);
      quad(rumPos, rumIdx, edge(i, -1.14), edge(i, -1), edge(j, -1.14), edge(j, -1), Y_RUMBLE, rumCol, C_RUMBLE[alt]);
      quad(rumPos, rumIdx, edge(i, 1), edge(i, 1.14), edge(j, 1), edge(j, 1.14), Y_RUMBLE, rumCol, C_RUMBLE[alt]);
      if (alt) {
        for (let l = 1; l < LANES; l++) {
          const off = -1 + (2 / LANES) * l;
          quad(dashPos, dashIdx, edge(i, off - 0.016), edge(i, off + 0.016), edge(j, off - 0.016), edge(j, off + 0.016), Y_DASH);
        }
      }
      if (i === 0 || i === 1) {
        for (let cIdx = 0; cIdx < 8; cIdx++) {
          if ((cIdx + i) % 2 === 0) {
            const oa = -1 + (2 * cIdx) / 8, ob = -1 + (2 * (cIdx + 1)) / 8;
            quad(startP, startI, edge(i, oa), edge(i, ob), edge(j, oa), edge(j, ob), Y_START);
          }
        }
      }
    }
    const meshOf = (pos, idx, mat, col) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      if (col) g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      scene.add(new THREE.Mesh(g, mat));
    };
    meshOf(roadPos, roadIdx, new THREE.MeshBasicMaterial({ vertexColors: true }), roadCol);
    meshOf(rumPos, rumIdx, new THREE.MeshBasicMaterial({ vertexColors: true }), rumCol);
    meshOf(dashPos, dashIdx, new THREE.MeshBasicMaterial({ color: 0xd8dce0 }));
    meshOf(startP, startI, new THREE.MeshBasicMaterial({ color: 0xe8ecef }));

    // ── 装饰：程序化网格 + InstancedMesh（每类 1 个 draw call）+ 合并接地阴影 ──
    const shPos = [], shIdx = [];
    const pushShadow = (cx, cz, rx, rz, ex, ez) => {
      // 贴地椭圆（12 边扇形，长轴横向 ex、短轴纵向 ez）
      const fx = rz, fz = -rx;   // 行进方向 = right 旋转 -90°
      const vi = shPos.length / 3;
      shPos.push(cx, Y_SHADOW, cz);
      for (let k = 0; k <= 12; k++) {
        const a = (k / 12) * Math.PI * 2;
        shPos.push(cx + rx * Math.cos(a) * ex + fx * Math.sin(a) * ez, Y_SHADOW, cz + rz * Math.cos(a) * ex + fz * Math.sin(a) * ez);
      }
      for (let k = 0; k < 12; k++) shIdx.push(vi, vi + 1 + k, vi + 2 + k);
    };
    const geos = buildSceneryGeos();
    const lists = { tree: [], treeYg: [], treeAu: [], bush: [], rock: [] };
    const vRnd = mulberry32(909090);   // 树色系抽取（与 placeScenery 种子独立）
    for (const seg of track.segments) {
      for (const sp of seg.sprites) {
        // 树按色系分桶：70% 常绿 / 18% 黄绿 / 12% 秋色
        const key = sp.type === 'tree'
          ? (vRnd() < 0.70 ? 'tree' : (vRnd() < 0.42 ? 'treeYg' : 'treeAu'))
          : sp.type;
        lists[key].push({ seg, sp });
        const w = track.worldAt(seg.index * SEG_LEN, sp.offset);
        pushShadow(w.x, w.z, w.rx, w.rz, sp.size * 0.40, sp.size * 0.22);
      }
    }
    const iRnd = mulberry32(424242);
    const M4 = new THREE.Matrix4(), Q4 = new THREE.Quaternion(), E4 = new THREE.Euler(),
          V3 = new THREE.Vector3(), S3 = new THREE.Vector3(), C3 = new THREE.Color();
    for (const type of ['tree', 'treeYg', 'treeAu', 'bush', 'rock']) {
      const list = lists[type];
      if (!list.length) continue;
      const inst = new THREE.InstancedMesh(geos[type],
        new THREE.MeshLambertMaterial({ vertexColors: true }), list.length);
      list.forEach((it, k) => {
        const w = track.worldAt(it.seg.index * SEG_LEN, it.sp.offset);
        E4.set(0, iRnd() * Math.PI * 2, 0);
        Q4.setFromEuler(E4);
        S3.set(it.sp.size, it.sp.size, it.sp.size);
        V3.set(w.x, 0, w.z);
        M4.compose(V3, Q4, S3);
        inst.setMatrixAt(k, M4);
        const t = 0.88 + iRnd() * 0.24;   // 逐棵明暗微差
        inst.setColorAt(k, C3.setScalar(t));
      });
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      scene.add(inst);
    }
    if (shIdx.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(shPos, 3));
      g.setIndex(shIdx);
      scene.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({
        color: 0x000000, transparent: true, opacity: 0.30, depthWrite: false })));
    }

    // ── 终点门架（起点线上：双柱 + 格纹横梁，圈程地标） ──
    {
      const a = track.worldAt(0, -1.5), b = track.worldAt(0, 1.5);
      const mid = { x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 };
      const span = Math.hypot(b.x - a.x, b.z - a.z);
      const gm2 = new THREE.MeshLambertMaterial({ color: 0x2a2f36 });
      for (const p of [a, b]) {
        const pil = new THREE.Mesh(new THREE.BoxGeometry(260, 1900, 260), gm2);
        pil.position.set(p.x, 950, p.z);
        scene.add(pil);
      }
      // 格纹横梁（双面可见，沿路右向摆放）
      const kc = document.createElement('canvas');
      kc.width = 128; kc.height = 32;
      const kg = kc.getContext('2d');
      for (let y = 0; y < 2; y++) for (let x = 0; x < 8; x++) {
        kg.fillStyle = (x + y) % 2 ? '#111418' : '#e8ecef';
        kg.fillRect(x * 16, y * 16, 16, 16);
      }
      const kt = new THREE.CanvasTexture(kc);
      kt.wrapS = THREE.RepeatWrapping;
      kt.repeat.set(4, 1);
      const beam = new THREE.Mesh(new THREE.BoxGeometry(span, 360, 120),
        new THREE.MeshLambertMaterial({ map: kt }));
      beam.position.set(mid.x, 1900, mid.z);
      beam.rotation.y = Math.atan2(-(b.z - a.z), b.x - a.x);
      scene.add(beam);
    }
  }

  /** AI 车模型（race.setup 后调用）：近处真模型（LOD 烘焙），远处快照 billboard。*/
  buildCars(race, assets) {
    if (!this.scene) return;
    this.carFarSprites = [];
    for (const ai of race.ais) {
      const mesh = carModelMesh(ai.def);
      this.scene.add(mesh);
      this.carSprites.push(mesh);
      // 远距 LOD：后视快照 billboard（>5500 单位时切换，Sprite 受雾影响）
      const v = assets && assets.carViews && assets.carViews[ai.def.key];
      let far = null;
      if (v && v.rear) {
        far = new THREE.Sprite(new THREE.SpriteMaterial({ map: threeTex(v.rear), transparent: true }));
        far.center.set(0.5, 0);
        far.userData.aspect = v.rear.height / v.rear.width;
        far.scale.set(1150, 1150 * far.userData.aspect, 1);
        far.visible = false;
        this.scene.add(far);
      }
      this.carFarSprites.push(far);
      const g = new THREE.CircleGeometry(1, 14);
      g.rotateX(-Math.PI / 2);
      const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
        color: 0x000000, transparent: true, opacity: 0.38, depthWrite: false }));
      m.scale.set(CAR_WORLD_W * 0.45, 1, CAR_WORLD_W * 0.91);
      m.position.y = Y_SHADOW;
      this.scene.add(m);
      this.carShadows.push(m);
    }
  }

  /** 每帧：相机跟随（位置/车道/高度 + 前瞻 + 抖动 + 侧倾 + 速度 FOV）+ 车精灵同步。*/
  updateFrame(race, track, dt) {
    if (!this.scene) return;
    const p = race.player;
    const cam = track.worldAt(p.position, p.playerX);
    const look = track.worldAt(p.position + 2600, p.playerX * 0.82);
    const shake = Math.max(race.shakeT > 0 ? race.shakeT / 0.3 : 0,
      p.offRoadShake * clamp(p.speed / 6000, 0, 1) * 0.7);
    this.camera.position.set(
      cam.x + (shake > 0 ? (Math.random() - 0.5) * 60 * shake : 0),
      CAMERA_HEIGHT + (shake > 0 ? (Math.random() - 0.5) * 34 * shake : 0),
      cam.z + (shake > 0 ? (Math.random() - 0.5) * 60 * shake : 0));
    this.camera.lookAt(look.x, CAMERA_HEIGHT - 40, look.z);
    // 拖拽环视：按住拖动偏转视角（偏移由 init 的指针事件维护），松开弹性回正
    if (!this.dragging) {
      const k = Math.min(1, 6.5 * (dt || 1 / 60));
      this.lookYaw = (this.lookYaw || 0) * (1 - k);
      this.lookPitch = (this.lookPitch || 0) * (1 - k);
    }
    this.camera.rotateY(this.lookYaw || 0);
    this.camera.rotateX(this.lookPitch || 0);
    this.camera.rotateZ(-p.steerVis * 0.035);   // 转向轻微侧倾
    // 速度 FOV（高速视野张开）
    const spd01 = clamp(p.speed / (MAX_SPEED * p.def.maxMul), 0, 1);
    this._fov = lerp(this._fov, 72 + 10 * spd01, Math.min(1, 6 * (dt || 1 / 60)));
    if (Math.abs(this.camera.fov - this._fov) > 0.05) {
      this.camera.fov = this._fov;
      this.camera.updateProjectionMatrix();
    }
    this.horizon.position.set(cam.x, 0, cam.z);
    // 太阳屏幕投影（供 2D 镜头光斑层）：地平线组只随相机平移，太阳世界位 = 组位 + 本地位
    if (!this._sunV) this._sunV = new THREE.Vector3();
    this._sunV.set(Math.cos(2.35) * 56000, 4200, Math.sin(2.35) * 56000)
      .add(this.horizon.position).project(this.camera);
    this.sunNdc = {
      x: this._sunV.x, y: this._sunV.y,
      vis: this._sunV.z < 1 && Math.abs(this._sunV.x) < 1.15 && Math.abs(this._sunV.y) < 1.15,
    };
    // 最近 3 辆允许 3D 模型（按环形距离排序；其余 billboard——软渲染恒定开销）
    const dzAbs = race.ais.map((ai, k) => {
      let d = (ai.z % track.length) - p.position;
      if (d > track.length / 2) d -= track.length;
      if (d < -track.length / 2) d += track.length;
      return { k, d: Math.abs(d) };
    });
    dzAbs.sort((a, b) => a.d - b.d);
    const modelOK = new Set();
    for (let j = 0; j < Math.min(3, dzAbs.length); j++) modelOK.add(dzAbs[j].k);
    for (let i = 0; i < race.ais.length && i < this.carSprites.length; i++) {
      const ai = race.ais[i], m = this.carSprites[i];
      const w = track.worldAt(ai.z, ai.offset);
      m.position.set(w.x, 0, w.z);
      // 车头朝行进方向：heading h 的前向 = (cos h, sin h)，
      // three.js rotation.y=0 时模型 +Z 朝世界 +Z → yaw = π/2 − h
      // 碰撞摆动：衰减正弦叠加 yaw（Race.update 维护 ai.wobble）
      const wob = ai.wobble > 0 ? Math.sin(performance.now() * 0.03) * ai.wobble * 0.22 : 0;
      m.rotation.y = Math.PI / 2 - w.h + wob;
      // 轮组滚动（原型 180° 翻转后局部 X 反向 → 取负；r ≈ 0.36×460）
      const spin = (ai.speed / 166) * (dt || 1 / 60);
      for (const wh of (m.userData.wheels || [])) wh.rotation.x -= spin;
      // 尾灯：黄昏常亮，刹车增强（只在近距模型可见时渲染开销才存在）
      const gm = m.userData.glowMats;
      if (gm) {
        const op = ai.braking ? 0.95 : 0.45;
        for (const s of gm) s.opacity = op;
      }
      this.carShadows[i].position.set(w.x, Y_SHADOW, w.z);
      // 远距 LOD：距离阈值（迟滞 8500/7500）+ 最近 3 辆上限（软渲染恒定开销）。
      // 其余车用快照 billboard（随距离放大抗雾），远处仍清晰可辨
      let dzR = (ai.z % track.length) - p.position;
      if (dzR > track.length / 2) dzR -= track.length;
      if (dzR < -track.length / 2) dzR += track.length;
      const near = modelOK.has(i) && (m.visible ? Math.abs(dzR) < 8500 : Math.abs(dzR) < 7500);
      m.visible = near;
      this.carShadows[i].visible = near;
      const far = this.carFarSprites && this.carFarSprites[i];
      if (far) {
        far.visible = !near;
        if (!near) {
          far.position.set(w.x, 0, w.z);
          // 远距尺寸补偿：随距离放大（上限 1.9×）——对抗雾衰减，远车可辨识更久
          const boost = Math.min(1.9, 1 + Math.abs(dzR) / 70000);
          far.scale.set(1150 * boost, 1150 * far.userData.aspect * boost, 1);
        }
      }
    }
  }

  render() { if (this.scene) this.renderer.render(this.scene, this.camera); }

  /** 场景销毁（几何/材质释放；keep 标记的跨场次缓存与 WeakMap 贴图不 dispose）。*/
  disposeScene() {
    if (!this.scene) return;
    this.scene.traverse(o => {
      if (o.isInstancedMesh && o.dispose) o.dispose();   // 实例矩阵/颜色 GPU 缓冲
      if (o.geometry && !o.geometry.userData.keep) o.geometry.dispose();
      if (o.material) {
        for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
          if (!m.userData.keep) m.dispose();
        }
      }
    });
    this.scene = null;
    this.horizon = null;
    this.carSprites = [];
    this.carShadows = [];
    this.carFarSprites = [];
  }
}

/** 装饰摆放（确定性种子）：沿段两侧，弯道外侧加密形成"树墙"引导视线。*/
function placeScenery(track) {
  const rnd = mulberry32(20261021);
  const types = ['tree', 'bush', 'rock'];
  const typeWeights = [0.55, 0.25, 0.20];
  const sizes = { tree: [1500, 2600], bush: [850, 1350], rock: [750, 1250] };
  // 全局净空校验：树按"本段横向偏移"摆放，但发夹弯的路会绕回来，
  // 内场位置的树会正好落在折返车道路面上（实测极速环道发夹 14 棵上墙）。
  // 逐精灵按世界坐标对全部中心线折线查距离，被挡则沿本段法向外推，仍不行放弃。
  const RUMBLE = ROAD_WIDTH * 1.14;
  const segDist = (px, pz, a, b) => {
    const dx = b.x - a.x, dz = b.z - a.z;
    const L2 = dx * dx + dz * dz;
    let t = L2 ? ((px - a.x) * dx + (pz - a.z) * dz) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - a.x - dx * t, pz - a.z - dz * t);
  };
  const clearOf = (seg, offset, size) => {
    const P = track.worldAt(seg.index * SEG_LEN, offset);
    const need = RUMBLE + size * 0.5;   // 树冠半宽计入净空
    for (let j = 0; j < track.n; j++) {
      if (Math.abs(j - seg.index) < 4 || Math.abs(j - seg.index) > track.n - 4) continue;
      if (segDist(P.x, P.z, track.pts[j], track.pts[j + 1]) < need) return false;
    }
    return true;
  };
  const tryPlace = (seg, type, offset, size) => {
    const sgn = offset < 0 ? -1 : 1;
    const mags = [Math.abs(offset)];
    let m = Math.abs(offset);
    while (m < 6.5) { m = Math.min(m * 1.35, 6.5); mags.push(m); if (m >= 6.5) break; }
    for (const mag of mags) {
      if (clearOf(seg, sgn * mag, size)) {
        seg.sprites.push({ type, offset: sgn * mag, size });
        return;
      }
    }
  };
  for (const seg of track.segments) {
    // 常规散布：每段 40% 概率放一棵，offset 路外随机远近
    if (rnd() < 0.40) {
      const roll = rnd();
      let acc = 0, type = 'tree';
      for (let i = 0; i < 3; i++) { acc += typeWeights[i]; if (roll < acc) { type = types[i]; break; } }
      const side = rnd() < 0.5 ? -1 : 1;
      const off = side * (1.7 + rnd() * 2.6);
      const [s0, s1] = sizes[type];
      tryPlace(seg, type, off, s0 + rnd() * (s1 - s0));
    }
    // 弯道外侧加密：|curve|>2 的段在外侧近处放引导树/石
    if (Math.abs(seg.curve) > 2 && rnd() < 0.7) {
      const type = rnd() < 0.7 ? 'tree' : 'rock';
      const side = seg.curve > 0 ? -1 : 1;   // 右弯外侧在左
      const [s0, s1] = sizes[type];
      tryPlace(seg, type, side * (1.55 + rnd() * 0.7), s0 + rnd() * (s1 - s0));
    }
    // 远景大树带：低概率、放更远（拉开纵深层级）
    if (rnd() < 0.12) {
      const side = rnd() < 0.5 ? -1 : 1;
      tryPlace(seg, 'tree', side * (3.8 + rnd() * 1.8), 2400 + rnd() * 1400);
    }
    // 深景森林带（与远车可见纵深匹配）：横向 1.4~2.2 万连成树墙，
    // 填补树带（~1.2 万）与山环（4.6 万）之间的空草地带
    if (rnd() < 0.25) {
      const side = rnd() < 0.5 ? -1 : 1;
      tryPlace(seg, 'tree', side * (6.5 + rnd() * 3.5), 3600 + rnd() * 1600);
    }
    // 超远巨树剪影带：横向 2.2~3 万，重雾里衔接远山轮廓
    if (rnd() < 0.10) {
      const side = rnd() < 0.5 ? -1 : 1;
      tryPlace(seg, 'tree', side * (10 + rnd() * 4), 5200 + rnd() * 1800);
    }
  }
  return track;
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

/** 碰撞冲击特效（2D 覆盖层）：火花/枝叶粒子抛洒 + 红色渐晕闪光。
 * 由 consumeEvents 的 collide 事件驱动（impactFX.burst）。*/
class ImpactFX {
  constructor() { this.sparks = []; this.flash = 0; this.flashF = 0; }

  /** force ∈ [0.2,1]；kind: 'car'（橙黄金属火花）| 'tree'（绿叶碎屑）。*/
  burst(force, kind, VW, VH) {
    const n = Math.round(14 + force * 26);
    const cx = VW / 2 + (Math.random() - 0.5) * VW * 0.14;
    const cy = VH * 0.56 + (Math.random() - 0.5) * VH * 0.06;
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.6;   // 向上扇形抛出
      const sp = (0.35 + Math.random() * 0.85) * (300 + force * 460);
      this.sparks.push({
        x: cx + (Math.random() - 0.5) * 60, y: cy,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: 0, ttl: 0.28 + Math.random() * 0.3,
        col: kind === 'tree'
          ? (Math.random() < 0.62 ? '#7fae4e' : (Math.random() < 0.5 ? '#4e8f3a' : '#c9b458'))
          : (Math.random() < 0.7 ? '#ffd27a' : '#ff9a3d'),
        w: 1.5 + Math.random() * 2.2,
      });
    }
    if (this.sparks.length > 120) this.sparks.splice(0, this.sparks.length - 120);
    this.flash = 0.32;
    this.flashF = force;
  }

  update(dt) {
    this.flash = Math.max(0, this.flash - dt);
    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const s = this.sparks[i];
      s.life += dt;
      if (s.life > s.ttl) { this.sparks.splice(i, 1); continue; }
      s.vy += 1050 * dt;               // 重力
      s.x += s.vx * dt; s.y += s.vy * dt;
    }
  }

  draw(ctx, VW, VH) {
    ctx.lineCap = 'round';
    for (const s of this.sparks) {
      const t = s.life / s.ttl;
      ctx.globalAlpha = 1 - t;
      ctx.strokeStyle = s.col;
      ctx.lineWidth = s.w;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(s.x - s.vx * 0.024, s.y - s.vy * 0.024);   // 拖尾
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (this.flash > 0) {
      const a = (this.flash / 0.32) * 0.32 * (0.4 + this.flashF * 0.6);
      const g = ctx.createRadialGradient(VW / 2, VH * 0.45, VH * 0.18, VW / 2, VH * 0.45, VH * 0.95);
      g.addColorStop(0, 'rgba(255,60,40,0)');
      g.addColorStop(1, `rgba(255,60,40,${a.toFixed(3)})`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, VW, VH);
    }
  }
}

/** 轮胎烟/草地尘（2D 覆盖层）：漂移、手刹、出界时从轮位冒出。*/
class SmokeFX {
  constructor() { this.list = []; }

  /** 每帧按状态发生率抛烟：handbrake/大转向+高速 = 白烟；onGrass = 土尘。*/
  update(dt, p, inp, VW, VH) {
    const spd01 = clamp(p.speed / (MAX_SPEED * p.def.maxMul), 0, 1);
    let rate = 0, dust = false;
    if (inp && inp.handbrake && p.speed > 2500) rate = 26;
    else if (Math.abs(p.steerVis) > 0.55 && spd01 > 0.55) rate = 14;
    if (p.onGrass && p.speed > 2200) { rate = Math.max(rate, 20); dust = true; }
    if (rate > 0 && Math.random() < rate * dt) {
      const side = Math.random() < 0.5 ? -1 : 1;
      this.list.push({
        x: VW * 0.5 + side * VW * (0.16 + Math.random() * 0.05),
        y: VH * 0.93 + Math.random() * VH * 0.03,
        r: 10 + Math.random() * 16,
        vr: 46 + Math.random() * 60,
        vy: -46 - Math.random() * 60,
        life: 0, ttl: 0.55 + Math.random() * 0.4,
        col: dust ? '138,118,84' : '188,192,198',
        a: dust ? 0.30 : 0.22,
      });
    }
    for (let i = this.list.length - 1; i >= 0; i--) {
      const s = this.list[i];
      s.life += dt;
      if (s.life > s.ttl) { this.list.splice(i, 1); continue; }
      s.r += s.vr * dt;
      s.y += s.vy * dt;
    }
    if (this.list.length > 80) this.list.splice(0, this.list.length - 80);
  }

  draw(ctx) {
    for (const s of this.list) {
      const t = s.life / s.ttl;
      const g = ctx.createRadialGradient(s.x, s.y, s.r * 0.2, s.x, s.y, s.r);
      g.addColorStop(0, `rgba(${s.col},${(s.a * (1 - t)).toFixed(3)})`);
      g.addColorStop(1, `rgba(${s.col},0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();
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
    this.shakeT = 0;
    this.collideCd = 0;       // 玩家碰撞冷却（防重叠期间每帧刷事件/连环砍速）
  }

  /** 组车：玩家 + 5 AI，双列 F1 式发车格（行距 2200 > 车长 2086 防叠车）。*/
  setup(playerDef, playerName, difficulty) {
    const track = this.track;
    this.difficulty = difficulty;
    this.player = new PlayerCar(playerDef, true);
    this.player.name = playerName || '玩家';
    // 双列格放在起点线后方的发车直道上（线前是弯道出口，实测 20~118° 偏差；
    // 线后 6600 内各赛道偏差 ≤16°）。玩家压线（+600），杆位最前（+6600）
    const GRID_ROW = [600, 3600, 6600];
    this.player.placeGrid(track, -GRID_ROW[0] / SEG_LEN, -0.42);
    this.ais = [];
    const others = CAR_DEFS.filter(d => d.key !== playerDef.key);
    for (let i = 0; i < 5; i++) {
      const ai = new AICar(others[i % others.length], AI_NAMES[i]);
      ai.z = GRID_ROW[2 - (i >> 1)];   // i=0,1 杆位排最前；i=4 与玩家并排压线
      ai.offset = (i % 2 === 0 ? 1 : -1) * 0.42;
      ai.aiBase = 1.010 - i * 0.022;   // 杆位 1.010 → 末排 0.922（整体提速 2.2%）
      ai.speed = 0;
      ai.lap = -1;             // 与玩家同规则：发车格不算圈
      ai._lap0 = Math.floor(ai.z / track.length);   // 圈数锚点（与 PlayerCar._lap0 同语义）
      this.ais.push(ai);
    }
    this.state = 'countdown';
    this.countdown = 3.8;
    this.time = 0;
    this.events = [];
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

    // ─── AI 推进 ───
    const all = [p, ...this.ais];
    for (const ai of this.ais) {
      driveLaneCar(ai, track, all, this.aiSpeedFactor(ai), dt);
      // 刹车灯判定（明显减速 → 尾灯辉光增强，渲染层读取 ai.braking）
      ai.braking = ai.speed < (ai._pv !== undefined ? ai._pv : ai.speed) - 25;
      ai._pv = ai.speed;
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

    // ─── 玩家 vs AI 碰撞（追尾惩罚；0.4s 冷却防连击刷屏/连环砍速） ───
    for (const ai of this.ais) {
      // 环形距离：正 = 对方在前
      let dzR = (ai.z % track.length) - p.position;
      if (dzR > track.length / 2) dzR -= track.length;
      if (dzR < -track.length / 2) dzR += track.length;
      if (this.collideCd <= 0 && Math.abs(dzR) < CAR_WORLD_W * 0.35 && Math.abs(ai.offset - p.playerX) < 0.46) {
        if (dzR > 0 && p.speed > ai.speed) {
          // 追尾前车：先记冲击力再减速（顺序反了 force 恒为下限）
          const force = clamp((p.speed - ai.speed) / 6000, 0.2, 1);
          p.speed = Math.min(p.speed, ai.speed * 0.55);
          p.position -= 60;   // 略微回弹防止穿模
          // 被撞 AI：动量前推 + 侧向让位 + 视觉摆动（下一帧 driveLaneCar 会纠正回走线）
          ai.speed = Math.min(ai.speed + force * 1400, MAX_SPEED * ai.def.maxMul);
          ai.offset = clamp(ai.offset + (ai.offset >= p.playerX ? 0.10 : -0.10), -0.95, 0.95);
          ai.wobble = Math.max(ai.wobble || 0, 0.3 + force * 0.5);
          this.events.push({ type: 'collide', force, kind: 'car', player: true });
          this.collideCd = 0.4;
        } else if (dzR < 0 && ai.speed > p.speed) {
          // 被追尾：AI 让线（driveLaneCar 下一帧处理），轻推玩家
          p.speed = Math.max(p.speed * 0.96, 200);
          p.position += 40;
          ai.wobble = Math.max(ai.wobble || 0, 0.35);
          this.events.push({ type: 'collide', force: 0.25, kind: 'car', player: true });
          this.collideCd = 0.4;
        }
      }
    }

    // ─── 玩家 vs 路边装饰碰撞（出界才会遇到） ───
    if (this.collideCd <= 0) {
      const pSeg = track.findSegment(p.position + PLAYER_Z);
      for (const sp of pSeg.sprites) {
        if (Math.abs(p.playerX - sp.offset) < sp.size / ROAD_WIDTH * 0.30 + 0.22) {
          const force = clamp(p.speed / 10000, 0.3, 1);
          p.speed *= 0.15;   // 撞树/岩：速度几乎清零
          p.playerX += (p.playerX - sp.offset > 0 ? 1 : -1) * 0.18;
          this.events.push({ type: 'collide', force, kind: 'tree', player: true });
          this.collideCd = 0.5;
          break;
        }
      }
    }

    if (this.shakeT > 0) this.shakeT -= dt;
    if (this.collideCd > 0) this.collideCd -= dt;
    for (const ai of this.ais) if (ai.wobble > 0) ai.wobble = Math.max(0, ai.wobble - dt * 1.3);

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

/* 排行榜（静态版）：localStorage 持久化，按赛道分别记录。
 * 旧 server.py API 已退役——静态托管（GitHub Pages 等）无后端。 */
const LB_KEY = 'racecar_leaderboard_v1';

function lbLoad() {
  try { return JSON.parse(localStorage.getItem(LB_KEY)) || []; }
  catch (e) { return []; }
}

async function postLeaderboard(payload) {
  try {
    const list = lbLoad();
    list.push(payload);
    list.sort((a, b) => (a.totalTime || 1e9) - (b.totalTime || 1e9));
    localStorage.setItem(LB_KEY, JSON.stringify(list.slice(0, 50)));
    return true;
  } catch (e) {
    showToast('排行榜保存失败（浏览器隐私模式？）');
    return false;
  }
}

async function showLeaderboard() {
  const list = $('board-list');
  const key = TRACKS[selectedTrack].key;
  const rows = lbLoad()
    .filter(e => (e.track || 'sprint_circuit') === key)
    .slice(0, 10)
    .map((e, i) => fmtBoardRow(i + 1, e, false)).join('');
  list.innerHTML = rows
    ? '<div class="res-row head"><span>名次</span><span></span><span>车手</span><span class="res-time">总时间</span><span class="res-time">最快圈</span></div>' + rows
    : '暂无记录，快来创造第一个！（本浏览器成绩）';
}

/* ══════════════════════════ 13. 主循环与启动 ══════════════════════════ */

function init() {
  const canvas = $('game-canvas');
  const overlay = $('overlay-canvas');
  const ctx = overlay.getContext('2d');   // 2D 覆盖层：驾驶舱 + 速度线（WebGL 主画布之上）
  const input = new Input();
  const audio = new AudioFX();
  let dpr = 1, VW = 0, VH = 0;

  // three.js 真 3D 渲染器（WebGL 不可用时 ok=false，页面降级为纯 2D 驾驶舱）
  const renderer3d = new Renderer3D(canvas);
  if (!renderer3d.ok) showToast('WebGL 不可用，3D 场景未启用');

  // 赛道按所选重建（startRace 里 new），这里先建第一条兜底（QA 钩子/渲染循环依赖）
  let track = new SegmentTrack(TRACKS[0].recipe, TRACKS[0].mapWP);
  placeScenery(track);
  let race = new Race(track);
  let assets = null;
let minimap = null;
let speedLines = new SpeedLines();
let impactFX = new ImpactFX();
let smokeFX = new SmokeFX();
  let selectedCar = 0;
  let lastT = performance.now();
  let fps = 60;
  const DEBUG = new URLSearchParams(location.search).has('debug');
  const AUTO = new URLSearchParams(location.search).has('auto');   // ?auto：autopilot 代驾（无头浏览器 QA 用）
  // QA 钩子：暴露玩家状态 + 几何赛道信息（E2E/诊断用）
  window.__race_debug = () => {
    const p = race.player;
    const seg = track.findSegment(p.position + PLAYER_Z);
    const pt = track.pts[seg.index];
    return { pos: Math.round(p.position), spd: Math.round(p.speed), lap: p.lap,
      x: +p.playerX.toFixed(2), grass: p.onGrass ? 1 : 0, segIdx: seg.index,
      curve: +seg.curve.toFixed(2), wx: Math.round(pt.x), wz: Math.round(pt.z),
      state: race.state, cd: +race.countdown.toFixed(2) };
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
    overlay.width = Math.round(VW * dpr);   // WebGL 画布尺寸由 renderer.setSize 管理
    overlay.height = Math.round(VH * dpr);
    renderer3d.resize(VW, VH, dpr);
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
      const v = assets && assets.carViews && assets.carViews[d.key];
      if (v && v.front) {
        v.front.className = 'car-shot';
        card.appendChild(v.front);   // 同一 canvas 节点随重建移动（无复制成本）
      } else {
        const ph = document.createElement('div');
        ph.className = 'car-shot car-shot-ph';
        ph.style.background = `linear-gradient(160deg, ${d.color} 55%, #1c2128 55%)`;
        card.appendChild(ph);
      }
      card.insertAdjacentHTML('beforeend',
        `<div class="car-name">${d.name}</div>
         <div class="car-stat">极速${'▲'.repeat(Math.round(d.maxMul * 4))} 加速${'▲'.repeat(Math.round(d.accMul * 4))} 抓地 ${'▲'.repeat(Math.round(d.gripMul * 4))}</div>`);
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
    renderer3d.buildScene(track, assets);   // 3D 场景随赛道重建
    renderer3d.buildCars(race, assets);
    hideScreens();
    speedLines = new SpeedLines();
    impactFX = new ImpactFX();
    smokeFX = new SmokeFX();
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
        audio.thud(e.force, e.kind);
        race.shakeT = 0.2 + e.force * 0.28;   // 抖动时长随冲击力
        impactFX.burst(e.force, e.kind, VW, VH);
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
    impactFX.update(dt);
    smokeFX.update(dt, p, race.state === 'racing' ? playerInput : null, VW, VH);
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
    let img = null;
    if (best) {
      const rear = assets.carViews && assets.carViews[best.ai.def.key];
      img = rear ? rear.rear : null;
    }
    _rearview = best ? { img, dist: -best.dz } : null;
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

  function render(dt) {
    const p = race.player;
    // three.js 真 3D 场景（天空/路面/精灵，相机跟随）
    if (renderer3d.ok && renderer3d.scene) {
      renderer3d.updateFrame(race, track, dt);
      renderer3d.render();
    } else {
      // WebGL 不可用降级：铺雾色底防止残影
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = 'rgb(255,150,82)';
      ctx.fillRect(0, 0, VW, VH);
    }

    // 2D 覆盖层：速度线 + 镜头光斑 + 驾驶舱（透明画布叠在 WebGL 之上）
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, VW, VH);
    // 太阳镜头光斑（加色横贯光带 + 两个幽灵圆，太阳可见时）
    const sn = renderer3d.sunNdc;
    if (sn && sn.vis) {
      const sx = (sn.x * 0.5 + 0.5) * VW, sy = (1 - (sn.y * 0.5 + 0.5)) * VH;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const fw = VW * 0.42, fh = 7;
      const fg = ctx.createLinearGradient(sx - fw, sy, sx + fw, sy);
      fg.addColorStop(0, 'rgba(255,170,110,0)');
      fg.addColorStop(0.5, 'rgba(255,205,150,0.30)');
      fg.addColorStop(1, 'rgba(255,170,110,0)');
      ctx.fillStyle = fg;
      ctx.fillRect(sx - fw, sy - fh, fw * 2, fh * 2);
      for (const [k, r, a] of [[-0.55, 9, 0.14], [-1.15, 15, 0.09]]) {
        const gx = sx + (sx - VW / 2) * k, gy = sy + (sy - VH / 2) * k;
        const gg2 = ctx.createRadialGradient(gx, gy, 1, gx, gy, r * 2);
        gg2.addColorStop(0, `rgba(255,190,130,${a})`);
        gg2.addColorStop(1, 'rgba(255,190,130,0)');
        ctx.fillStyle = gg2;
        ctx.beginPath(); ctx.arc(gx, gy, r * 2, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }
    speedLines.draw(ctx, VW, VH);
    impactFX.draw(ctx, VW, VH);
    smokeFX.draw(ctx);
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
    if (race.state !== 'idle') render(dt);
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

  // ── 比赛中拖拽环视：按住拖动旋转镜头，松开弹性回正 ──
  // 覆盖画布是 pointer-events:none（事件穿透设计），绑 window 并过滤 UI 目标；
  // pointer 统一鼠标/触屏
  let camDrag = null;
  window.addEventListener('pointerdown', e => {
    if (race.state !== 'racing' && race.state !== 'countdown') return;
    if (e.target && e.target.closest && e.target.closest('#touch-controls, .screen, #toast, #debug-overlay')) return;
    camDrag = { x: e.clientX, y: e.clientY };
    renderer3d.dragging = true;
    document.body.style.cursor = 'grabbing';
    e.preventDefault();
  });
  window.addEventListener('pointermove', e => {
    if (!camDrag) return;
    const dx = e.clientX - camDrag.x, dy = e.clientY - camDrag.y;
    camDrag.x = e.clientX; camDrag.y = e.clientY;
    // 拖动方向 = 视线移动方向：拖右看右（yaw−）、拖下看下（pitch−）
    renderer3d.lookYaw = clamp((renderer3d.lookYaw || 0) - dx * 0.0042, -2.7, 2.7);
    renderer3d.lookPitch = clamp((renderer3d.lookPitch || 0) - dy * 0.0032, -0.5, 0.45);
  });
  const endCamDrag = () => {
    camDrag = null;
    renderer3d.dragging = false;
    document.body.style.cursor = '';
  };
  window.addEventListener('pointerup', endCamDrag);
  window.addEventListener('pointercancel', endCamDrag);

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

  $('btn-start').onclick = async () => {
    audio.ensure(); audio.resume();
    await assetsReady;   // 选车卡片用 3D 快照，需等程序化素材就绪（启动后 ~百 ms）
    showScreen('screen-select'); buildTrackGrid(); buildCarGrid();
  };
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
