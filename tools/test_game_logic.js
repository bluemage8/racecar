/* test_game_logic.js - game.js（第一视角伪 3D 版）纯逻辑单元测试（node）.
 *
 * 覆盖：
 * 1. 段式赛道：段数/总长/闭环 closeGap/高度闭合/弯度有限/findSegment 环绕/maxCurvAhead
 * 2. 装饰摆放：不挡路（offset 在路缘外）、数量、无 NaN
 * 3. lane 车辆物理：油门加速、离心外甩、出界减速、位置环绕
 * 4. 整场试跑（Race + 玩家 autopilot 代驾）：6 车完赛 3 圈、圈数计数正确、
 *    玩家基本保持在路面内、无 NaN、无穿模（offset 范围）
 * 5. 工具函数：fmtTime / clamp / lerp / fogF
 *
 * 运行：node tools/test_game_logic.js
 */
'use strict';

const path = require('path');
const G = require(path.join(__dirname, '..', 'web', 'game.js'));

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.error('  ✗ ' + msg); }
}
function section(t) { console.log('\n== ' + t + ' =='); }

/* ─────────── 1. 段式赛道 ─────────── */
section('段式赛道');
const track = new G.SegmentTrack(G.ROAD_RECIPE);
ok(track.n > 150 && track.n < 800, `段数 ${track.n} 在 [150, 800]`);
ok(track.length > 60000 && track.length < 160000, `总长 ${track.length.toFixed(0)} 在 [60000, 160000]（SEG_LEN=${G.SEG_LEN}）`);
ok(track.closeGap < 0.10, `闭环误差 closeGap=${track.closeGap.toFixed(4)} < 10%`);
ok(Math.abs(track.lastY) < 1, `高度闭合 lastY=${track.lastY.toFixed(2)} ≈ 0`);

let curvFinite = true;
for (const s of track.segments) if (!isFinite(s.curve)) curvFinite = false;
ok(curvFinite, '全部段弯度有限（无 NaN/Infinity）');

// findSegment 环绕：负数与超长都要折回
const fs0 = G.SegmentTrack.prototype.findSegment.call(track, -100);
ok(fs0.index === track.n - 1 || fs0.index === track.n - 2, `z=-100 → 段 ${fs0.index}（末段）`);
const fs1 = track.findSegment(track.length + 100);
ok(fs1.index === 0, `z=L+100 → 段 ${fs1.index}（首段）`);

// 急弯前瞻：几何赛道最急弯段（|curve| 最大）前方 24 段内 maxCurvAhead 应显著 > 0
let hairpinIdx = -1, hairpinC = 0;
track.segments.forEach((s, i) => { if (Math.abs(s.curve) > Math.abs(hairpinC)) { hairpinC = s.curve; hairpinIdx = i; } });
ok(hairpinIdx > 0 && Math.abs(hairpinC) >= 3, `急弯段存在（index=${hairpinIdx}, curve=${hairpinC.toFixed(1)}）`);
const mca = track.maxCurvAhead(hairpinIdx * G.SEG_LEN, 24);
ok(mca >= 3, `急弯前瞻最大弯度 ${mca.toFixed(1)} ≥ 3（AI 会在此大幅减速）`);

/* ─────────── 2. 装饰摆放 ─────────── */
section('装饰摆放');
G.placeScenery(track);
let spriteCount = 0, minAbsOff = Infinity, spFinite = true, onRoad = 0;
for (const s of track.segments) {
  for (const sp of s.sprites) {
    spriteCount++;
    if (!isFinite(sp.offset) || !isFinite(sp.size)) spFinite = false;
    minAbsOff = Math.min(minAbsOff, Math.abs(sp.offset));
    if (Math.abs(sp.offset) < 1.0) onRoad++;   // 路缘内侧 = 挡路
  }
}
ok(spriteCount > 200, `装饰总数 ${spriteCount} > 200`);
ok(spFinite, '装饰 offset/size 全部有限');
ok(onRoad === 0, `无装饰侵入路面（|offset|≥1，侵入数 ${onRoad}）`);
ok(minAbsOff >= 1.0, `装饰最小路缘距离 ${minAbsOff.toFixed(2)} ≥ 1.0`);

// 确定性：同种子重摆结果一致
const track2 = new G.SegmentTrack(G.ROAD_RECIPE);
G.placeScenery(track2);
let same = true;
outer: for (let i = 0; i < track.n; i++) {
  const a = track.segments[i].sprites, b = track2.segments[i].sprites;
  if (a.length !== b.length) { same = false; break; }
  for (let k = 0; k < a.length; k++) {
    if (a[k].offset !== b[k].offset || a[k].size !== b[k].size) { same = false; break outer; }
  }
}
ok(same, '同种子装饰摆放确定性一致');

/* ─────────── 3. lane 车辆物理 ─────────── */
section('lane 车辆物理');
const def = G.CAR_DEFS[0];
const car = new G.PlayerCar(def, true);
car.placeGrid(track, 7, 0.42);
ok(car.lap === -1, '发车 lap=-1（发车段不算圈）');
ok(Math.abs(car.position - (track.length - 7 * G.SEG_LEN)) < 1e-6, `发车位置 = 线后 7 段（${car.position.toFixed(0)}）`);

// 全油门直道 4 秒：速度显著上升且不超 maxS×maxMul
const inputFull = { throttle: 1, brake: 0, steer: 0, handbrake: false };
for (let t = 0; t < 4; t += 1 / 60) car.update(1 / 60, inputFull, track);
const maxS = G.MAX_SPEED * def.maxMul;
ok(car.speed > maxS * 0.5 && car.speed <= maxS, `4 秒全油门速度 ${car.speed.toFixed(0)} ∈ (0.5max, max]（max=${maxS.toFixed(0)}）`);

// 弯道离心：入右弯（curve ≥ 2）不转向 → 被推向左侧（playerX 减小）。
// 几何赛道弯段位置由 mapWP 形状决定，动态查找最急右弯段
let rightIdx = -1, rightC = 0;
track.segments.forEach((s, i) => { if (s.curve > rightC) { rightC = s.curve; rightIdx = i; } });
ok(rightIdx > 0 && rightC >= 1.5, `右弯段存在（index=${rightIdx}, curve=${rightC.toFixed(1)}）`);
const carC = new G.PlayerCar(def, true);
carC.placeGrid(track, 7, 0);
carC.speed = G.MAX_SPEED * 0.8;
carC.position = ((rightIdx - 8) * G.SEG_LEN + track.length) % track.length;
carC._absStart = carC.position; carC.total = 0;
const xBefore = carC.playerX;
for (let t = 0; t < 0.6; t += 1 / 60) carC.update(1 / 60, inputFull, track);
ok(carC.playerX < xBefore - 0.05, `右弯全速不转向被离心外甩（playerX ${xBefore.toFixed(2)} → ${carC.playerX.toFixed(2)}）`);

// 出界减速：把车推出路缘，速度应被压制（慢速时弯道离心可把车推回路内，onGrass 非持续）
const carG = new G.PlayerCar(def, true);
carG.placeGrid(track, 7, 0.0);
carG.speed = G.MAX_SPEED;
carG.playerX = 1.8;   // 深入草地
let grassSeen = false;
for (let t = 0; t < 3.0; t += 1 / 60) { carG.update(1 / 60, inputFull, track); if (carG.onGrass) grassSeen = true; }
ok(carG.speed < 6500, `出界 3 秒速度被压到 ${carG.speed.toFixed(0)} < 6500`);
ok(grassSeen, 'onGrass 标记曾生效（出界即减速）');

// 手刹急转：同等时间横移更大
const carH = new G.PlayerCar(def, true);
carH.placeGrid(track, 7, 0);
carH.speed = G.MAX_SPEED * 0.7;
const carH2 = new G.PlayerCar(def, true);
carH2.placeGrid(track, 7, 0);
carH2.speed = G.MAX_SPEED * 0.7;
const inSteer = { throttle: 1, brake: 0, steer: 1, handbrake: false };
const inSteerHb = { throttle: 1, brake: 0, steer: 1, handbrake: true };
for (let t = 0; t < 0.6; t += 1 / 60) carH.update(1 / 60, inSteer, track);
for (let t = 0; t < 0.6; t += 1 / 60) carH2.update(1 / 60, inSteerHb, track);
ok(carH2.playerX - carH.playerX > 0.1, `手刹转向更横（普通 ${carH.playerX.toFixed(2)} vs 手刹 ${carH2.playerX.toFixed(2)}）`);

// 位置环绕：轨道车模式（每帧拉回中线，纯测 z 向运动）——position 应回绕、total 单调
const carL = new G.PlayerCar(def, true);
carL.placeGrid(track, 7, 0);
carL.speed = 8000;
let posOk = true, lastTotal = -1;
for (let t = 0; t < (track.length / 8000) * 1.2 && carL.total < track.length + 100; t += 1 / 60) {
  carL.update(1 / 60, inputFull, track);
  carL.playerX = 0;             // 模拟轨道约束：本测试只验证 z 向推进
  if (carL.total < lastTotal) posOk = false;
  lastTotal = carL.total;
  if (carL.position < 0 || carL.position >= track.length) posOk = false;
}
ok(posOk && carL.position >= 0 && carL.position < track.length, `环绕推进 position∈[0,L)（${carL.position.toFixed(0)}）total 单调（${carL.total.toFixed(0)}）`);
ok(carL.total >= track.length, `从发车格跑满一整圈（相对里程 ${carL.total.toFixed(0)} ≥ L=${track.length}）`);

/* ─────────── 4. 整场试跑（玩家 autopilot 代驾 + 5 AI） ─────────── */
section('整场试跑');
const race = new G.Race(track);
race.setup(G.CAR_DEFS[0], 'autopilot', 'normal');

// 玩家代驾：复用 computeAI 的 vTarget/offsetTarget，
// 转向 = 反馈（朝目标线）+ 离心前馈（顶住弯道外甩）
function autopilotInput(p, trk, others) {
  const { vTarget, offsetTarget } = G.computeAI(p, trk, others, 0.88);
  const seg = trk.findSegment(p.position + G.PLAYER_Z);
  const spd01 = p.speed / (G.MAX_SPEED * p.def.maxMul);
  const dxRate = G.STEER_RATE * (0.25 + 0.75 * spd01) * Math.sqrt(p.def.gripMul);
  const centri = dxRate * spd01 * seg.curve * G.CENTRIFUGAL / Math.sqrt(p.def.gripMul);
  const fb = (offsetTarget - p.playerX) * 3.0;
  return {
    throttle: p.speed < vTarget - 100 ? 1 : 0,
    brake: p.speed > vTarget + 800 ? 1 : 0,
    steer: G.clamp(fb + centri / (dxRate || 1), -1, 1),
    handbrake: false,
  };
}

let simT = 0, maxAbsX = 0, offRoadFrames = 0, totalFrames = 0, sawNaN = false;
let playerFinishEvent = null, goSeen = false, raceOverSeen = false;
const MAX_SIM = 600;   // 600s 上限（超时 = 卡死/太慢）
while (race.state !== 'finished' && simT < MAX_SIM) {
  const dt = 1 / 60;
  const inp = autopilotInput(race.player, track, [race.player, ...race.ais]);
  race.update(dt, inp);
  simT += dt;
  for (const e of race.events) {
    if (e.type === 'go') goSeen = true;
    if (e.type === 'playerFinish') playerFinishEvent = e;
    if (e.type === 'raceOver') raceOverSeen = true;
  }
  totalFrames++;
  if (!isFinite(race.player.playerX) || !isFinite(race.player.position) || !isFinite(race.player.speed)) sawNaN = true;
  maxAbsX = Math.max(maxAbsX, Math.abs(race.player.playerX));
  if (Math.abs(race.player.playerX) > 1.0) offRoadFrames++;
}
ok(goSeen, '发车事件 go 已触发');
ok(!!playerFinishEvent, `玩家完赛事件已触发（simT=${simT.toFixed(1)}s）`);
ok(raceOverSeen, 'raceOver 事件已触发');
ok(!sawNaN, '全程无 NaN');
ok(race.player.lapTimes.length === G.TOTAL_LAPS, `玩家圈时记录 ${race.player.lapTimes.length} = TOTAL_LAPS ${G.TOTAL_LAPS}（发车段不算圈）`);
ok(race.player.lap === G.TOTAL_LAPS, `玩家最终 lap=${race.player.lap} = ${G.TOTAL_LAPS}`);
ok(simT < MAX_SIM, `完赛用时 ${simT.toFixed(1)}s < ${MAX_SIM}s 上限`);
const lapsStr = race.player.lapTimes.map(t => t.toFixed(1)).join('/');
ok(race.player.lapTimes.every(t => t > 15 && t < 90), `圈时合理（每圈 15-90s：${lapsStr}）`);
ok(offRoadFrames / totalFrames < 0.08, `出界帧占比 ${(offRoadFrames / totalFrames * 100).toFixed(1)}% < 8%`);
ok(maxAbsX < 2.0, `最大横向偏移 ${maxAbsX.toFixed(2)} < 2.0（未撞场外装饰区）`);

let aiAllFinished = true, aiOffRoad = false;
for (const ai of race.ais) {
  if (!ai.finished) aiAllFinished = false;
  if (Math.abs(ai.offset) > 0.96) aiOffRoad = true;
  if (!isFinite(ai.z) || !isFinite(ai.speed)) aiAllFinished = false;
}
ok(aiAllFinished, '5 辆 AI 全部完赛且无 NaN');
ok(!aiOffRoad, 'AI offset 全程 ∈ [-0.95, 0.95]（路内）');

const order = race.order();
ok(order[0] && order[0].finished, `冠军已完赛（${order[0].name}）`);
ok(order.length === 6, `名次表 6 车（${order.map(c => c.name).join(' > ')}）`);
ok(order.every((c, i) => i === 0 || (order[i - 1].finishTime ?? Infinity) <= (c.finishTime ?? Infinity) || !(c.finished && order[i - 1].finished)), '完赛者按时间排序');

/* ─────────── 5. 工具函数 ─────────── */
section('工具函数');
ok(G.fmtTime(0) === '0:00.00', `fmtTime(0) = ${G.fmtTime(0)}`);
ok(G.fmtTime(83.456) === '1:23.45', `fmtTime(83.456) = ${G.fmtTime(83.456)}`);
ok(G.fmtTime(null) === '--:--.--', 'fmtTime(null) 占位');
ok(G.clamp(5, 0, 3) === 3 && G.clamp(-1, 0, 3) === 0, 'clamp 边界');
ok(G.lerp(0, 10, 0.25) === 2.5, 'lerp 中点');
ok(G.fogF(0) === 1 && G.fogF(1) < 0.02 && G.fogF(1) > 0, `fogF(0)=1, fogF(1)=${G.fogF(1).toFixed(4)} 单调衰减`);
ok(G.fogF(0.5) > G.fogF(0.8), 'fogF 随距离衰减');

/* ─────────── 6. 多赛道覆盖（全部平路赛道） ─────────── */
section('多赛道覆盖');
for (const tDef of G.TRACKS) {
  const trk = new G.SegmentTrack(tDef.recipe, tDef.mapWP);
  ok(trk.n > 150 && trk.n < 800, `[${tDef.name}] 段数 ${trk.n} 在 [150, 800]`);
  ok(trk.length > 60000 && trk.length < 160000, `[${tDef.name}] 总长 ${trk.length.toFixed(0)} 在 [60000, 160000]`);
  ok(Math.abs(trk.lastY) < 1, `[${tDef.name}] 高度闭合 lastY=${trk.lastY.toFixed(2)} ≈ 0（全程平路）`);
  ok(trk.segments.every(s => isFinite(s.curve)), `[${tDef.name}] 全部段弯度有限`);
  ok(trk.segments.every(s => isFinite(s.mapX) && isFinite(s.mapY)), `[${tDef.name}] 小地图 2D 坐标全部有限`);

  // 小地图闭合：首段与末段应相邻（≤2 段间距；不闭合时会是数千单位豁口）
  const mmA = trk.segments[0], mmB = trk.segments[trk.n - 1];
  const mmD = Math.hypot(mmA.mapX - mmB.mapX, mmA.mapY - mmB.mapY);
  ok(mmD < G.SEG_LEN * 2, `[${tDef.name}] 小地图首尾相邻 ${mmD.toFixed(1)} < ${G.SEG_LEN * 2}（几何闭环）`);

  // 路边装饰净空：精灵基点（含树冠半宽）不得落在任何路段路面/路肩上
  // （发夹弯内场的树会落在折返车道 —— placeScenery 全局净空校验防回归）
  G.placeScenery(trk);
  const RUMBLE = G.ROAD_WIDTH * 1.14;
  const segDist = (px, pz, a, b) => {
    const dx = b.x - a.x, dz = b.z - a.z;
    const L2 = dx * dx + dz * dz;
    let t = L2 ? ((px - a.x) * dx + (pz - a.z) * dz) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - a.x - dx * t, pz - a.z - dz * t);
  };
  let spritesN = 0, blocked = 0;
  for (const sg of trk.segments) {
    for (const sp of sg.sprites) {
      spritesN++;
      const P = trk.worldAt(sg.index * G.SEG_LEN, sp.offset);
      const need = RUMBLE + sp.size * 0.5;
      for (let j = 0; j < trk.n; j++) {
        if (Math.abs(j - sg.index) < 4 || Math.abs(j - sg.index) > trk.n - 4) continue;
        if (segDist(P.x, P.z, trk.pts[j], trk.pts[j + 1]) < need) { blocked++; break; }
      }
    }
  }
  ok(blocked === 0 && spritesN > 100,
    `[${tDef.name}] 装饰净空：${spritesN} 棵、挡路 ${blocked}（须为 0）`);

  // 整场 autopilot 试跑：6 车完赛、无 NaN
  const rc = new G.Race(trk);
  rc.setup(G.CAR_DEFS[0], 'autopilot', 'normal');
  let simT2 = 0, sawNaN2 = false;
  const MAX_SIM2 = 600;
  while (rc.state !== 'finished' && simT2 < MAX_SIM2) {
    const inp2 = autopilotInput(rc.player, trk, [rc.player, ...rc.ais]);
    rc.update(1 / 60, inp2);
    simT2 += 1 / 60;
    if (!isFinite(rc.player.playerX) || !isFinite(rc.player.position) || !isFinite(rc.player.speed)) sawNaN2 = true;
  }
  ok(rc.state === 'finished' && !sawNaN2, `[${tDef.name}] autopilot ${simT2.toFixed(1)}s 完赛、全程无 NaN`);
  ok(rc.player.lapTimes.length === G.TOTAL_LAPS, `[${tDef.name}] 圈时记录 ${rc.player.lapTimes.length} = ${G.TOTAL_LAPS}`);
  ok(rc.player.lapTimes.every(t => t > 10 && t < 120), `[${tDef.name}] 圈时合理（${rc.player.lapTimes.map(t => t.toFixed(1)).join('/')}）`);
}

/* ─────────── 7. 碰撞物理（冷却/动量传递/AI 反应） ─────────── */
section('碰撞物理');
{
  const trk = new G.SegmentTrack(G.TRACKS[0].recipe, G.TRACKS[0].mapWP);
  const rc = new G.Race(trk);
  rc.setup(G.CAR_DEFS[0], 't', 'normal');
  rc.state = 'racing';   // 跳过倒计时（countdown 期间 update 不跑物理）
  const p = rc.player, ai = rc.ais[0];
  const idle = { throttle: 0, brake: 0, steer: 0, handbrake: 0 };
  // 追尾：玩家贴上前方 AI（dz < 402 且横向重叠）
  p.position = 5000; p.playerX = ai.offset; p.speed = 9000;
  ai.z = p.position + 250; ai.speed = 3000;
  rc.update(1 / 60, idle);
  const ev = rc.events.filter(e => e.type === 'collide');
  ok(ev.length === 1 && ev[0].kind === 'car', `追尾产生 collide 事件（${ev.length} 个）`);
  ok(p.speed < 2500, `玩家减速至前车节奏（实测 ${p.speed.toFixed(0)} < 2500）`);
  ok(ai.speed > 3000, `被撞 AI 动量前推（${ai.speed.toFixed(0)} > 3000）`);
  ok(ai.wobble > 0, `AI 视觉摆动激活（${ai.wobble.toFixed(2)}）`);
  ok(rc.collideCd > 0.3, `碰撞冷却激活（${rc.collideCd.toFixed(2)}s）`);
  // 冷却期内不重复触发
  rc.events.length = 0;
  ai.speed = 1000;
  rc.update(1 / 60, idle);
  ok(rc.events.filter(e => e.type === 'collide').length === 0, '冷却期内同接触不重复触发');
  // 冷却耗尽后可再次触发
  for (let i = 0; i < 30; i++) rc.update(1 / 60, idle);   // 0.5s
  ok(rc.collideCd <= 0, '冷却 0.5s 后耗尽');
}
{
  // 撞树：放在精灵旁边全速通过
  const trk2 = new G.SegmentTrack(G.TRACKS[0].recipe, G.TRACKS[0].mapWP);
  G.placeScenery(trk2);
  const seg = trk2.segments.find(s => s.sprites.length > 0);
  const sp = seg.sprites[0];
  const rc2 = new G.Race(trk2);
  rc2.setup(G.CAR_DEFS[0], 't', 'normal');
  rc2.state = 'racing';
  const p2 = rc2.player;
  const idle = { throttle: 0, brake: 0, steer: 0, handbrake: 0 };
  // findSegment(p.position + PLAYER_Z) 须命中 seg：扫整个命中窗口
  let hit = null;
  for (let dz = 0; dz < G.SEG_LEN; dz += 50) {
    p2.position = seg.index * G.SEG_LEN - G.PLAYER_Z + dz;
    rc2.events.length = 0;
    p2.speed = 8000; p2.playerX = sp.offset;
    rc2.collideCd = 0;
    rc2.update(1 / 60, idle);
    hit = rc2.events.find(e => e.type === 'collide' && e.kind === 'tree');
    if (hit) break;
  }
  ok(hit && hit.force >= 0.3, `撞树产生 tree 事件（force ${hit ? hit.force.toFixed(2) : '无'}）`);
  ok(p2.speed < 8000 * 0.2, `撞树后速度骤降（${p2.speed.toFixed(0)}）`);
  ok(Math.abs(p2.playerX - sp.offset) > 0.1, `玩家被弹出精灵横向范围（${p2.playerX.toFixed(2)} vs ${sp.offset.toFixed(2)}）`);
}

/* ─────────── 8. 发车格（双列、无视觉重叠、杆位最快） ─────────── */
section('发车格');
{
  const trk = new G.SegmentTrack(G.TRACKS[0].recipe, G.TRACKS[0].mapWP);
  const rc = new G.Race(trk);
  rc.setup(G.CAR_DEFS[0], 'grid', 'normal');
  const cars = [rc.player, ...rc.ais];
  // 无视觉重叠：任意两车要么纵向隔开（≥ 车长 2086），要么横向错开（≥ 半路宽 0.5）
  let overlap = 0, pairs = 0;
  for (let a = 0; a < cars.length; a++) {
    for (let b = a + 1; b < cars.length; b++) {
      const za = cars[a].z !== undefined ? cars[a].z : cars[a].position;
      const zb = cars[b].z !== undefined ? cars[b].z : cars[b].position;
      const oa = cars[a].offset !== undefined ? cars[a].offset : cars[a].playerX;
      const ob = cars[b].offset !== undefined ? cars[b].offset : cars[b].playerX;
      pairs++;
      let dz = Math.abs(za - zb);
      if (Math.abs(dz - trk.length) < 2000) dz = trk.length - dz;   // 环形就近
      if (dz < 2000 && Math.abs(oa - ob) < 0.5) overlap++;
    }
  }
  ok(overlap === 0, `发车格无视觉重叠（${pairs} 对车，重叠 ${overlap}）`);
  ok(rc.ais[0].aiBase > rc.ais[4].aiBase, `杆位最快（AI0 ${rc.ais[0].aiBase.toFixed(3)} > AI4 ${rc.ais[4].aiBase.toFixed(3)}）`);
  // 玩家在末排且与 AI4 并排（同 z 不同 offset）
  const pz = rc.player.position, az = rc.ais[4].z;
  ok(Math.abs(pz - az) < 1, `玩家与 AI4 末排并排（Δz ${Math.abs(pz - az).toFixed(0)}）`);
  ok(Math.abs(rc.player.playerX - rc.ais[4].offset) > 0.5, `并排横向错开（Δoffset ${Math.abs(rc.player.playerX - rc.ais[4].offset).toFixed(2)}）`);
}

/* ─────────── 汇总 ─────────── */
console.log(`\n==== ${pass} 通过 / ${fail} 失败 ====`);
process.exit(fail ? 1 : 0);
