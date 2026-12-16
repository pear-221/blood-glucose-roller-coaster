/* ============================================================
   你的血糖过山车 · 血糖模型（服务端口径）
   ------------------------------------------------------------
   本文件与前端 你的血糖过山车.html 里的模型**逐行一致**：
   同一组常量（MODEL）、同一个顺序缓冲系数（orderFactor）、同一个吸收核（simulate）。

   为什么后端要有一份？
     数据库 schema 里 meals.peak 的注释写的是「服务端重算的峰值，不信任前端传值」。
     要让这句话成立，服务端必须自己算得出来。所以这里做了移植，并用基准值反向验证：

         标准餐（白米饭 + 清炒绿叶菜 + 清蒸鱼）四种吃法
         先吃饭 8.34 → 先吃菜 7.79 → 先吃菜和鱼 7.30 → 三重干预（参照） 5.46

     这个断言在 apitest.js 里，跑不过就说明移植走样了。

   零依赖：只用 Node 内置能力，不引任何 npm 包。
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

/* ---------- 模型常量（与前端一字不差） ---------- */
const MODEL = {
  G0: 5.0, A_SCALE: 0.075, K_BASE: 0.0130, SIGMA: 0.46,
  ORDER_PEAK: 0.40, ORDER_TAU: 0.45,
  VINEGAR_GI: 0.55, VINEGAR_TAU: 1.12,
  ACT_DECAY: 55, SIGMA_T_EXP: 0.65, DT: 1, T_MAX: 180
};

const ACTIVITY = {
  none:  { label: '静坐不动',        boost: 0,   dur: 0 },
  walk:  { label: '餐后散步 15 分钟', boost: 2.8, dur: 15 },
  brisk: { label: '餐后快走 30 分钟', boost: 3.4, dur: 30 },
};

const glOf = f => f.gi * f.carb / 100;

/* ---------- 顺序缓冲系数 S ----------
   对每种碳水食物，统计「在它被吸收时，胃里有多少缓冲物质（纤维+蛋白+脂肪）」。
   先于它吃的算全额；与它同餐共食的按 exp(-Δt/9min) 衰减计入。
   （这是本作品用于教学模拟的参数化处理，不是文献里的现成公式） */
function orderFactor(meal, mealMinutes) {
  const K = 9;
  const n = meal.length;
  if (n === 0) return 0;
  const times = meal.map((f, i) => (i + 0.5) / n * mealMinutes);
  const buffers = meal.map(f => f.fiber + f.pro + f.fat);
  const totalBuffer = buffers.reduce((a, b) => a + b, 0);
  if (totalBuffer <= 0) return 0;
  let wSum = 0, glSum = 0;
  for (let i = 0; i < n; i++) {
    const gl = glOf(meal[i]);
    if (gl < 2) continue;
    let cov = 0;
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const d = times[j] - times[i];
      cov += (d < 0 ? 1 : Math.exp(-d / K)) * buffers[j];
    }
    cov = Math.min(1, cov / totalBuffer);
    wSum += gl * cov; glSum += gl;
  }
  return glSum > 0 ? wSum / glSum : 0;
}

/* ---------- 曲线：对数正态吸收核 + 一阶消除 ---------- */
function simulate(meal, opts) {
  opts = opts || {};
  const mealMinutes = opts.mealMinutes == null ? 15 : opts.mealMinutes;
  const activity = opts.activity || 'none';
  const vinegar = !!opts.vinegar;

  const n = meal.length;
  if (n === 0) return null;

  const S = orderFactor(meal, mealMinutes);
  const act = ACTIVITY[activity] || ACTIVITY.none;

  const comps = meal.map((f, i) => {
    const gl = glOf(f), isCarb = gl >= 2;
    const giEff = isCarb ? f.gi * (1 - MODEL.ORDER_PEAK * S) * (vinegar ? MODEL.VINEGAR_GI : 1) : f.gi;
    const A = MODEL.A_SCALE * giEff * f.carb / 100;
    const tauBase = f.cat === '饮料' ? 18 : (isCarb ? 28 : 42);
    const tau = tauBase * (1 + MODEL.ORDER_TAU * S) * (vinegar ? MODEL.VINEGAR_TAU : 1);
    // 吃得越慢，吸收越分散（幂函数放大离散度；15 分钟为校准基准，故指数项在此处恰好为 1）
    const sigma = MODEL.SIGMA * (1 + 0.30 * S) * Math.pow(mealMinutes / 15, MODEL.SIGMA_T_EXP);
    const start = (i + 0.5) / n * mealMinutes;
    return { A, tau, sigma, start };
  });

  const kernel = (dt, tau, sigma) => {
    if (dt <= 0.2) return 0;
    const mu = Math.log(tau);
    return Math.exp(-Math.pow(Math.log(dt) - mu, 2) / (2 * sigma * sigma)) / (dt * sigma);
  };

  const pts = []; let G = MODEL.G0; let auc = 0;
  const mealEnd = mealMinutes;
  for (let t = 0; t <= MODEL.T_MAX + 1e-9; t += MODEL.DT) {
    let absorb = 0;
    for (const c of comps) absorb += c.A * kernel(t - c.start, c.tau, c.sigma);
    let k = MODEL.K_BASE;
    if (act.dur > 0) {
      // 活动窗口从「用餐结束」开始算，而不是饭还没吃完就开始走
      const wS = mealEnd, durEnd = mealEnd + act.dur;
      let f = 0;
      if (t >= wS) f = (t <= durEnd) ? 1 : Math.exp(-(t - durEnd) / MODEL.ACT_DECAY);
      k *= (1 + act.boost * f);
    }
    G += (absorb - k * (G - MODEL.G0)) * MODEL.DT;
    if (G < MODEL.G0 * 0.85) G = MODEL.G0 * 0.85;
    auc += Math.max(0, G - MODEL.G0) * MODEL.DT;
    pts.push({ t, g: G });
  }

  let peak = -1, tPeak = 0;
  for (const p of pts) if (p.g > peak) { peak = p.g; tPeak = p.t; }
  const g120 = (pts.find(p => Math.abs(p.t - 120) < 0.5) || { g: G }).g;
  return { pts, peak, tPeak, g120, auc, S };
}

/* ---------- 知识库：从 seed/foods.json 读，与前端同一份数据源 ---------- */
let _foods = null;
function loadFoods() {
  if (_foods) return _foods;
  const p = path.join(__dirname, 'seed', 'foods.json');
  _foods = JSON.parse(fs.readFileSync(p, 'utf8'));
  return _foods;
}
function foodById(id) {
  return loadFoods().find(f => f.id === id) || null;
}
/* 把「食物 id 有序数组」变成模型能吃的对象数组（顺序即进食顺序，是核心变量） */
function mealFromIds(ids) {
  const out = [];
  for (const id of ids) {
    const f = foodById(id);
    if (!f) return { error: 'unknown food id: ' + id };
    out.push({
      id: f.id, name: f.name, cat: f.cat,
      gi: f.gi, carb: f.carb, fiber: f.fiber, pro: f.pro, fat: f.fat,
    });
  }
  return { meal: out };
}

/* 标准餐四种吃法 —— 基准值反向验证用。
   2026-10-18：标签与前端实验01 的选项命名对齐（前端 P0 科学一致性：先吃饭/先吃菜/先吃菜和鱼），
   ids 与峰值一个字节没动 —— 只改显示名。/api/model 对外返回的就是这份。 */
const BASELINE = [
  { key: 'a', label: '先吃饭',        ids: ['rice', 'greens', 'fish'],  m: 15, a: 'none',  v: false, peak: 8.34 },
  { key: 'b', label: '先吃菜',        ids: ['greens', 'rice', 'fish'],  m: 15, a: 'none',  v: false, peak: 7.79 },
  { key: 'c', label: '先吃菜和鱼',    ids: ['greens', 'fish', 'rice'],  m: 15, a: 'none',  v: false, peak: 7.30 },
  { key: 'd', label: '三重干预（参照）', ids: ['greens', 'fish', 'rice'],  m: 30, a: 'brisk', v: true,  peak: 5.46 },
];

module.exports = { MODEL, ACTIVITY, glOf, orderFactor, simulate, loadFoods, foodById, mealFromIds, BASELINE };
