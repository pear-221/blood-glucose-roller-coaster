/* ============================================================
   你的血糖过山车 · 服务端（零依赖）
   ------------------------------------------------------------
   只用 Node 内置的 http + node:sqlite，不装任何 npm 包。
   启动： node --no-warnings server.js      （或双击 start.cmd）
   默认端口 8787，可用环境变量 PORT 改。

   它提供什么：
     · 真 HTTP 服务进程
     · 真 SQLite 磁盘库（tangheng.db，表结构来自 schema.sql）
     · 一组 REST 接口（下面 GET /api/openapi 会自描述）
     · 服务端重算餐后峰值（不信任前端传值）

   隐私：不记录请求 IP、不建用户表、时间戳只到「天」。
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const db = require('./db.js');
const model = require('./model.js');

const PORT = Number(process.env.PORT || 8787);
/* 云端沙箱只注入 PORT，并且要求绑 0.0.0.0 才可能被反向代理访问到；
   本机双击 start.cmd 时不带 PORT，就只绑回环地址 —— 不把库顺手暴露给整个局域网。 */
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const SERVICE = '你的血糖过山车 · 后端';
const API_VERSION = '1.1';

/* 隐私声明（健康检查与接口清单共用，前端也照它显示）：
   登录是「可选增强」——不登录也能用全部功能，此时记录落在 uid=0（访客）。 */
const PRIVACY = {
  accounts: 'optional',
  accounts_why: '登录为可选；只存用户名 + 口令散列，不存邮箱 / 手机号 / 真实姓名',
  guest_uid: 0,
  ip_logging: false,
  device_fingerprint: false,
  timestamp_granularity: 'day',
};

/* 应用本体在哪：本作品会以多个名字出现在不同交付包里（发布副本叫 index.html，
   参赛包叫 你的血糖过山车.html），所以按候选名依次找，而不是写死一个文件名。 */
const APP_NAMES = ['你的血糖过山车.html', 'index.html', 'app.html'];
const APP_HTML = (function findApp() {
  const dirs = [path.join(__dirname, '..'), __dirname, path.join(__dirname, '..', '作品本体')];
  for (const d of dirs) {
    for (const n of APP_NAMES) {
      const p = path.join(d, n);
      try { if (fs.existsSync(p)) return p; } catch (e) { /* 继续找 */ }
    }
  }
  return path.join(__dirname, '..', APP_NAMES[0]);   // 找不到也返回一个，报错时能把路径打出来
})();

/* ---------------- 工具 ---------------- */
function send(res, code, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(code, {
    'Content-Type': (type || 'application/json') + '; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    // 前端可能从 file:// 打开，所以放开 CORS；服务端不读 Cookie、不建身份
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buf);
}
const json = (res, code, o) => send(res, code, JSON.stringify(o, null, 1), 'application/json');
const bad = (res, msg, code) => json(res, code || 400, { ok: false, error: msg });

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => {
      n += c.length;
      if (n > (limit || 64 * 1024)) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch (e) { reject(new Error('body 不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/* 与前端 _sig() 完全一致：食物 id 序列|时长|活动|醋 */
function makeSig(items, minutes, activity, vinegar) {
  return items.join(',') + '|' + minutes + '|' + activity + '|' + (vinegar ? 1 : 0);
}

/* ---------------- 可选登录：口令散列与会话 ----------------
   设计取舍：登录是为了「让记录跟着人走」，不是「验证身份」。
   所以只存用户名 + 口令散列，不存邮箱 / 手机号 / 真实姓名 / 头像。
   不登录 = 访客，一切功能照常，记录落在 uid=0。 */
const SESSION_DAYS = 30;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pw), salt, 32).toString('hex');
}
function verifyPassword(pw, stored) {
  if (!stored || stored.indexOf(':') < 0) return false;
  const parts = stored.split(':');
  const calc = crypto.scryptSync(String(pw), parts[0], 32);
  const want = Buffer.from(parts[1], 'hex');
  return calc.length === want.length && crypto.timingSafeEqual(calc, want);   // 定长比较
}
function newToken() { return crypto.randomBytes(32).toString('hex'); }
function plusDays(n) { return db.day(new Date(Date.now() + n * 86400000)); }

/* 从 Authorization: Bearer <token> 取当前用户；无 / 无效 → null（按访客处理）

   ⚠ 2026-10-18 增加回退通道 `?t=<token>`：
   实测某些托管平台（如 WorkBuddy 云端沙箱）在反向代理层会用它自己的 JWT
   **覆盖**请求的 Authorization 头 —— 用服务端调试接口回显发现，
   传进来的 header_prefix 是「Bearer eyJhbGciO」（Base64 的 {"alg…），
   而我们的 token 是 64 位十六进制。结果是所有需鉴权接口一律 401。
   这不是代码问题，也不是账号问题，是平台行为，改前端后端都绕不开。
   于是加一条查询参数通道：优先读 Authorization，读不到再读 ?t=。
   本地与自建服务器仍然走标准头（优先），只有平台改头时才走回退。 */
function authUser(req, url) {
  const hdr = String(req.headers['authorization'] || '');
  const q = url ? String(url.searchParams.get('t') || '') : '';
  let tok = null;
  const mh = /^Bearer\s+([a-f0-9]{16,128})$/i.exec(hdr);
  if (mh) tok = mh[1];
  else {
    /* header 被平台改写了才启用回退；且只接受我们自己那种 64 位十六进制 token */
    const mq = /^([a-f0-9]{16,128})$/i.exec(q);
    if (mq) tok = mq[1];
  }
  if (!tok) return null;
  const s = db.getSession(tok);
  if (!s) return null;
  const u = db.open().prepare('SELECT id, username, role FROM users WHERE id=?').get(s.uid);
  return u ? { uid: u.id, username: u.username, role: u.role, token: tok } : null;
}

/* 管理员校验：不是管理员就当场拒绝并回话，返回 null 让调用方直接 return
   （url 一路传下去，供 authUser 的 ?t= 回退通道用，见 authUser 的注释） */
function requireAdmin(req, res, url) {
  const me = authUser(req, url);
  if (!me) { bad(res, '需要登录后才能访问管理员接口', 401); return null; }
  if (me.role !== 'admin') { bad(res, '当前账号不是管理员', 403); return null; }
  return me;
}

/* 演示用管理员：库里一个账号都没有时，建一个 admin / admin123（仅本地演示用，可自行改口令）。
   这是为了让评委能当场体验「管理员能干什么」，不是给公网用的默认口令。 */
function ensureDemoAdmin() {
  try {
    if (db.countUsers() > 0) return false;
    db.createUser('admin', hashPassword('admin123'), 'admin');
    return true;
  } catch (e) { return false; }
}

/* ---------------- 接口 ---------------- */
const ROUTES = [];

function route(method, pattern, handler) {
  ROUTES.push({ method, re: pattern, keys: [], handler, pattern });
}

/* GET /api/health —— 前端靠它判断「在线还是本地」 */
route('GET', /^\/api\/health$/, (req, res) => {
  // 服务端数据库不可用（运行时没有 node:sqlite）时也要如实回话：
  // ok:false + service 仍在，前端据此显示「服务端在，但库不可用」，而不是假装在线。
  if (db.ENGINE !== 'sqlite') {
    return json(res, 200, {
      ok: false,
      service: SERVICE,
      api_version: API_VERSION,
      runtime: { node: process.version },
      db: { engine: db.ENGINE, ready: false, why: db.ENGINE_WHY },
      tables: {}, rows: 0,
      model: { baseline_ok: modelBaselineOk(), baseline: model.BASELINE.map(b => b.peak) },
      privacy: PRIVACY,
    });
  }
  const c = db.counts();
  const total = db.TABLES.reduce((a, t) => a + c[t], 0);
  json(res, 200, {
    ok: true,
    service: SERVICE,
    api_version: API_VERSION,
    runtime: { node: process.version },
    db: { engine: 'SQLite (node:sqlite)', ready: true, file: path.basename(db.DB_FILE), schema: 'schema.sql', kb_version: db.KB_VERSION },
    tables: c,
    rows: total,
    // 账号表单独报：登录是可选增强，账号数据不参与导出
    system_tables: db.sysCounts(),
    // 服务端模型自检：四种标准吃法必须复现基准，否则说明模型被改坏了
    model: { baseline_ok: modelBaselineOk(), baseline: model.BASELINE.map(b => b.peak), checks: statValue('model_checks') },
    privacy: PRIVACY,
  });
});

function statValue(key) {
  try {
    const r = db.open().prepare('SELECT value FROM stats WHERE key = ?').get(key);
    return r ? r.value : 0;
  } catch (e) { return null; }
}

function modelBaselineOk() {
  for (const b of model.BASELINE) {
    const r = model.mealFromIds(b.ids);
    if (r.error) return false;
    const out = model.simulate(r.meal, { mealMinutes: b.m, activity: b.a, vinegar: b.v });
    if (!out || Math.abs(out.peak - b.peak) > 0.005) return false;
  }
  return true;
}

/* GET /api/model —— 把服务端那份模型摊开，供前端逐项核对
   ------------------------------------------------------------
   本作品的模型在两个地方各有一份实现（前端 JS 与 服务端 model.js）。
   「两边一致」这句话不能只写在文档里，所以开了这个接口：
   服务端用它自己的模型现算四个基准峰值、以及每个吃法的顺序缓冲系数 S；
   前端拿到后与自己那份逐项比对，对不上就在页面上如实报出来。
   每次调用还会往 stats 表记一笔 model_checks —— 核对这件事本身也落进数据库。 */
route('GET', /^\/api\/model$/, (req, res) => {
  const baseline = model.BASELINE.map(b => {
    const r = model.mealFromIds(b.ids);
    if (r.error) return { key: b.key, label: b.label, error: r.error, ok: false };
    const out = model.simulate(r.meal, { mealMinutes: b.m, activity: b.a, vinegar: b.v });
    return {
      key: b.key, label: b.label, ids: b.ids,
      minutes: b.m, activity: b.a, vinegar: b.v,
      peak: out ? Number(out.peak.toFixed(4)) : null,
      t_peak: out ? out.tPeak : null,
      S: out ? Number(out.S.toFixed(6)) : null,
      expected: b.peak,
      ok: !!out && Math.abs(out.peak - b.peak) < 0.005,
    };
  });
  let checks = null;
  try { checks = db.bumpStat('model_checks', 1); } catch (e) { checks = null; }
  json(res, 200, {
    ok: true,
    service: SERVICE,
    runtime: { node: process.version },
    /* 前端 MODEL 必须与这份逐项相同；前端会自己比，不比不知道 */
    constants: model.MODEL,
    order_kernel: {
      K: 9,
      peak_lever: model.MODEL.ORDER_PEAK,
      tau_lever: model.MODEL.ORDER_TAU,
      note: '顺序缓冲系数 S：排在前面的缓冲物算满格，排在后面的按 exp(-Δt/K) 折扣',
    },
    baseline,
    baseline_ok: baseline.every(b => b.ok),
    checks,
  });
});

/* GET /api/foods?src=&cat=&gl_min=&q=&sort=&limit=&offset= */
route('GET', /^\/api\/foods$/, (req, res, m, url) => {
  const q = url.searchParams;
  const where = [], args = [];
  if (q.get('src')) { where.push('src = ?'); args.push(q.get('src')); }
  if (q.get('cat')) { where.push('cat = ?'); args.push(q.get('cat')); }
  if (q.get('gl_min') !== null) { where.push('gl >= ?'); args.push(Number(q.get('gl_min')) || 0); }
  if (q.get('q')) { where.push('name LIKE ?'); args.push('%' + q.get('q') + '%'); }
  const sort = q.get('sort') === 'gl_asc' ? 'gl ASC' : (q.get('sort') === 'name' ? 'name ASC' : 'gl DESC');
  const limit = Math.min(500, Math.max(1, Number(q.get('limit')) || 200));
  const offset = Math.max(0, Number(q.get('offset')) || 0);
  const sql = 'SELECT * FROM foods ' + (where.length ? 'WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY ' + sort + ' LIMIT ? OFFSET ?';
  const rows = db.open().prepare(sql).all(...args, limit, offset);
  const cnt = db.open().prepare('SELECT COUNT(*) AS n FROM foods ' +
    (where.length ? 'WHERE ' + where.join(' AND ') : '')).get(...args).n;
  json(res, 200, {
    ok: true, total: cnt, count: rows.length, limit, offset,
    index_used: [
      q.get('src') ? 'src 索引' : null,
      q.get('gl_min') !== null ? 'gl 索引' : null,
      q.get('q') ? 'name LIKE（SQLite 全表扫描）' : null,
    ].filter(Boolean).join(' + ') || '主键/全表',
    foods: rows.map(r => ({ ...r, meals: JSON.parse(r.meals) })),
  });
});

/* GET /api/foods/:id */
route('GET', /^\/api\/foods\/([A-Za-z0-9_]+)$/, (req, res, m) => {
  const row = db.open().prepare('SELECT * FROM foods WHERE id = ?').get(m[1]);
  if (!row) return bad(res, 'food not found: ' + m[1], 404);
  json(res, 200, { ok: true, food: { ...row, meals: JSON.parse(row.meals) } });
});

route('GET', /^\/api\/sources$/, (req, res) => {
  json(res, 200, { ok: true, sources: db.open().prepare('SELECT * FROM sources ORDER BY code').all() });
});

route('GET', /^\/api\/hacks$/, (req, res) => {
  const rows = db.open().prepare('SELECT * FROM hacks ORDER BY n').all();
  json(res, 200, { ok: true, count: rows.length, hacks: rows.map(r => ({ ...r, acts: JSON.parse(r.acts) })) });
});

/* POST /api/meals —— 服务端重算峰值并落库（不信任前端传值） */
route('POST', /^\/api\/meals$/, async (req, res, m, url) => {
  let body;
  try { body = await readBody(req); } catch (e) { return bad(res, e.message); }

  const items = Array.isArray(body.items) ? body.items : null;
  if (!items || !items.length) return bad(res, 'items 必须是非空数组（食物 id，顺序即进食顺序）');
  if (items.length > 30) return bad(res, 'items 最多 30 项');

  const minutes = Number(body.minutes == null ? 15 : body.minutes);
  if (!(minutes >= 5 && minutes <= 40)) return bad(res, 'minutes 必须在 5–40 之间');
  const activity = body.activity || 'none';
  if (!['none', 'walk', 'brisk'].includes(activity)) return bad(res, 'activity 只能是 none / walk / brisk');
  const vinegar = !!body.vinegar;

  const built = model.mealFromIds(items);
  if (built.error) return bad(res, built.error);

  const out = model.simulate(built.meal, { mealMinutes: minutes, activity, vinegar });
  if (!out) return bad(res, '空餐盘，算不出曲线');

  const me = authUser(req, url);      // 登录了就归属到本人；没登录按访客记（uid=0）
  const sig = makeSig(items, minutes, activity, vinegar);
  const rec = db.logMeal({
    uid: me ? me.uid : 0,
    sig, items: JSON.stringify(items), minutes, activity, vinegar: vinegar ? 1 : 0,
    peak: +out.peak.toFixed(2), g120: +out.g120.toFixed(2), auc: +out.auc.toFixed(2),
    created_at: db.day(),
  });
  const agg = db.open().prepare('SELECT * FROM meal_stats WHERE sig = ?').get(sig);
  json(res, 200, {
    ok: true,
    id: rec.id,
    duplicated_today: rec.duplicated,
    created_at: rec.created_at,   // 只到「天」——响应里就能看见，不用信文档
    sig,
    attributed_to: me ? me.username : null,   // null = 访客（未登录）
    recomputed_by: 'server',
    peak: +out.peak.toFixed(2),
    tPeak: out.tPeak,
    g120: +out.g120.toFixed(2),
    auc: +out.auc.toFixed(2),
    S: +out.S.toFixed(3),
    same_meal_n: agg ? agg.n : 1,
    pts: body.with_curve ? out.pts.map(p => +p.g.toFixed(3)) : undefined,
    note: '峰值由服务端按与前端同一套模型重算；created_at 只到「天」。',
  });
});

/* GET /api/meals/stats —— meal_stats 聚合视图 */
route('GET', /^\/api\/meals\/stats$/, (req, res, m, url) => {
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  /* 真实记录优先排在最前：预置样本有 120 组，若只按 n 排序，
     LIMIT 会把真实记录挤出结果集，导致客户端根本拿不到真人那几组。 */
  const rows = db.open().prepare(
    "SELECT sig, n, avg_peak, min_peak, max_peak, " +
    "CASE WHEN sig LIKE '%|preset|%' THEN 1 ELSE 0 END AS is_preset " +
    "FROM meal_stats ORDER BY is_preset ASC, n DESC, avg_peak ASC LIMIT ?"
  ).all(limit);
  const d = db.open();
  const total = d.prepare('SELECT COUNT(*) AS n FROM meals').get().n;
  /* 预置样本（模型推算轨）与真人记录必须分开报：
     预置样本带 activity='preset' 标记，是模型批量推算出来的，不是有人真吃过。
     混在一起统计会让「样本量」虚高，也会让「先别当结论」的提示失真。 */
  const realN = d.prepare("SELECT COUNT(*) AS n FROM meals WHERE activity <> 'preset'").get().n;
  const presetN = d.prepare("SELECT COUNT(*) AS n FROM meals WHERE activity = 'preset'").get().n;
  // 真实分组数直接查库，不受上面的 LIMIT 截断影响
  const realGroups = d.prepare("SELECT COUNT(DISTINCT sig) AS n FROM meals WHERE activity <> 'preset'").get().n;
  json(res, 200, {
    ok: true,
    total_records: total,        // 总行数（含预置样本，仅作库规模参考）
    real_records: realN,         // 真人记录数
    preset_records: presetN,     // 预置样本数（模型推算轨）
    groups: rows.length,         // 本次返回的分组数
    real_groups: realGroups,     // 真人记录去重分组数（全量，不受 limit 影响）
    stats: rows.map(r => ({
      sig: r.sig, n: r.n,
      avg_peak: +r.avg_peak.toFixed(2), min_peak: +r.min_peak.toFixed(2), max_peak: +r.max_peak.toFixed(2),
      track: r.is_preset ? 'model' : 'real',   // 标明这一组属于哪一轨
      items: (() => { try { const f = d.prepare('SELECT items FROM meals WHERE sig=? LIMIT 1').get(r.sig); return JSON.parse(f.items); } catch (e) { return []; } })(),
    })),
    note: realN < 5 ? '真人记录还少（' + realN + ' 条），先别当结论。' : null,
  });
});

route('GET', /^\/api\/meals\/stats\/(.+)$/, (req, res, m) => {
  const sig = decodeURIComponent(m[1]);
  const row = db.open().prepare('SELECT * FROM meal_stats WHERE sig = ?').get(sig);
  if (!row) return bad(res, 'no records for sig: ' + sig, 404);
  json(res, 200, { ok: true, sig, ...row });
});

/* GET /api/crowd —— 「大家的账」：主食下肚在第一个 vs 最后一个，平均峰值差多少
   （前端离线时用 IndexedDB 里那份，在线时直接查服务端真库，两边口径一致） */
route('GET', /^\/api\/crowd$/, (req, res) => {
  const rows = db.open().prepare(
    `SELECT m.items, m.peak, m.activity,
       (SELECT f.cat FROM json_each(m.items) je JOIN foods f ON f.id = je.value
          ORDER BY CAST(je.key AS INTEGER) LIMIT 1) AS first_cat,
       (SELECT f.cat FROM json_each(m.items) je JOIN foods f ON f.id = je.value
          ORDER BY CAST(je.key AS INTEGER) DESC LIMIT 1) AS last_cat
     FROM meals m WHERE json_array_length(m.items) >= 2`
  ).all();
  let bs = 0, bn = 0, ls = 0, ln = 0, preset = 0, real = 0;
  rows.forEach(r => {
    if (r.activity === 'preset') preset++; else real++;
    if (r.first_cat === '主食') { bs += r.peak; bn++; }
    if (r.last_cat === '主食') { ls += r.peak; ln++; }
  });
  const baseAvg = bn ? bs / bn : 0, lastAvg = ln ? ls / ln : 0;
  json(res, 200, {
    ok: true, total: rows.length, preset, real,
    baseN: bn, baseAvg: +baseAvg.toFixed(2),
    lastN: ln, lastAvg: +lastAvg.toFixed(2),
    cutPct: (bn && ln && baseAvg > 0) ? +((baseAvg - lastAvg) / baseAvg * 100).toFixed(1) : 0,
    rows: rows.map(r => ({ items: r.items, peak: r.peak, activity: r.activity })),
  });
});

/* GET /api/footprints?kind=&limit= */
route('GET', /^\/api\/footprints$/, (req, res, m, url) => {
  const q = url.searchParams, where = [], args = [];
  if (q.get('kind')) { where.push('kind = ?'); args.push(q.get('kind')); }
  const limit = Math.min(200, Math.max(1, Number(q.get('limit')) || 50));
  const rows = db.open().prepare('SELECT kind, key, hits, updated_at FROM footprints ' +
    (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY hits DESC LIMIT ?').all(...args, limit);
  json(res, 200, { ok: true, count: rows.length, footprints: rows });
});

/* POST /api/footprints/hit —— {kind, key} */
route('POST', /^\/api\/footprints\/hit$/, async (req, res) => {
  let body;
  try { body = await readBody(req, 4 * 1024); } catch (e) { return bad(res, e.message); }
  const kind = String(body.kind || '').slice(0, 24);
  const key = String(body.key || '').slice(0, 60);
  if (!kind || !key) return bad(res, 'kind 与 key 都不能为空');
  const hits = db.hitFootprint(kind, key);
  json(res, 200, { ok: true, kind, key, hits });
});

/* ---------------- 可选登录接口 ----------------
   动机是「让记录跟着人走」，不是「验证身份」：只要用户名 + 口令，
   不要邮箱 / 手机号。不登录也能用全部功能（记录落在本机）。 */

/* POST /api/auth/register —— {username, password} */
route('POST', /^\/api\/auth\/register$/, async (req, res) => {
  let body;
  try { body = await readBody(req, 4 * 1024); } catch (e) { return bad(res, e.message); }
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!/^[A-Za-z0-9_\u4e00-\u9fa5]{2,20}$/.test(username)) return bad(res, '用户名 2–20 位，限中英文、数字、下划线');
  if (password.length < 6) return bad(res, '口令至少 6 位');
  if (db.findUserByName(username)) return bad(res, '这个名字已经有人用了，换一个', 409);
  const uid = db.createUser(username, hashPassword(password));
  const token = newToken();
  db.createSession(token, uid, plusDays(SESSION_DAYS));
  json(res, 200, {
    ok: true, token,
    user: { id: uid, username, role: 'user' },
    expires_in_days: SESSION_DAYS,
    note: '只存用户名与口令散列，不存邮箱 / 手机号 / 真实姓名。',
  });
});

/* POST /api/auth/login —— {username, password} */
route('POST', /^\/api\/auth\/login$/, async (req, res) => {
  let body;
  try { body = await readBody(req, 4 * 1024); } catch (e) { return bad(res, e.message); }
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const u = db.findUserByName(username);
  if (!u || !verifyPassword(password, u.pass_hash)) return bad(res, '用户名或口令不对', 401);
  const token = newToken();
  db.createSession(token, u.id, plusDays(SESSION_DAYS));
  json(res, 200, {
    ok: true, token,
    user: { id: u.id, username: u.username, role: u.role },
    expires_in_days: SESSION_DAYS,
  });
});

/* POST /api/auth/logout —— 撤销当前令牌 */
route('POST', /^\/api\/auth\/logout$/, (req, res, m, url) => {
  const me = authUser(req, url);
  if (me) db.deleteSession(me.token);
  json(res, 200, { ok: true });
});

/* GET /api/auth/me —— 当前登录态（未登录也回 200，logged_in:false） */
route('GET', /^\/api\/auth\/me$/, (req, res, m, url) => {
  const me = authUser(req, url);
  if (!me) return json(res, 200, { ok: true, logged_in: false });
  json(res, 200, { ok: true, logged_in: true, user: { id: me.uid, username: me.username, role: me.role } });
});

/* GET /api/me/meals —— 「我的记录」：只返回当前登录者自己的记录 */
route('GET', /^\/api\/me\/meals$/, (req, res, m, url) => {
  const me = authUser(req, url);
  if (!me) return bad(res, '需要登录才能查看「我的记录」', 401);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const rows = db.listUserMeals(me.uid, limit);
  json(res, 200, {
    ok: true, username: me.username, count: rows.length,
    /* count 是「这次取回来几条」，total 是「一共记过几顿」——
       前端的「我试过的 N 顿」用的是 total，免得 limit=8 时把 N 说小。 */
    total: db.countUserMeals(me.uid),
    meals: rows.map(r => ({
      id: r.id, sig: r.sig,
      items: (() => { try { return JSON.parse(r.items); } catch (e) { return []; } })(),
      minutes: r.minutes, activity: r.activity, vinegar: r.vinegar,
      peak: r.peak, g120: r.g120, auc: r.auc, created_at: r.created_at,
    })),
  });
});

/* ---------------- 管理员：运营看板 + 记录明细 + 知识库维护 ----------------
   管理员的职责是「维护内容」，不是「管理用户」：
   默认看的是聚合统计；只有「按账号看记录」这一条会落到个人明细，
   所以它单独一个接口、单独收窄口径（见下面 /api/admin/meals 的注释）。
   改知识库必须留痕。 */

/* GET /api/admin/meals?uid=&limit= —— 按账号看记录明细（仅管理员）
   这是全站唯一会露出「谁吃了什么」的接口，所以口径刻意收窄：
   必须显式带管理员令牌；uid 不传就只给汇总，传了才看那一个账号；
   回用户名（用户自填的那个），手机号 / 邮箱 / 真名 / IP / 设备指纹从来没存过；
   预置演示数据（activity='preset'）默认不算进「真人在用」。 */
route('GET', /^\/api\/admin\/meals$/, (req, res, m, url) => {
  const me = requireAdmin(req, res, url); if (!me) return;
  const raw = url.searchParams.get('uid');
  let uid;
  if (raw !== null && raw !== '') {
    uid = Number(raw);
    // 明确拒绝坏参数，别静默当成「访客」——那会让人以为查的是 uid=0
    if (!Number.isFinite(uid) || uid < 0) return bad(res, 'uid 要是非负整数', 400);
  }
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const who = db.listUsersWithMeals();
  const out = db.listAllMeals({ uid: uid, limit: limit });
  json(res, 200, {
    ok: true, admin: me.username,
    total: out.total, showing: out.rows.length,
    uid: (uid === undefined ? null : uid),
    users: who.users, guest_meals: who.guest,
    meals: out.rows.map(r => ({
      id: r.id, uid: r.uid, username: r.username,
      items: (() => { try { return JSON.parse(r.items); } catch (e) { return []; } })(),
      minutes: r.minutes, activity: r.activity, vinegar: r.vinegar,
      peak: r.peak, g120: r.g120, auc: r.auc, created_at: r.created_at,
    })),
  });
});

/* GET /api/admin/overview —— 运营看板（仅管理员） */
route('GET', /^\/api\/admin\/overview$/, (req, res, m, url) => {
  const me = requireAdmin(req, res, url); if (!me) return;
  json(res, 200, Object.assign({ ok: true, admin: me.username }, db.overviewStats()));
});

/* GET /api/admin/kb/changes —— 知识库改动留痕 */
route('GET', /^\/api\/admin\/kb\/changes$/, (req, res, m, url) => {
  const me = requireAdmin(req, res, url); if (!me) return;
  json(res, 200, { ok: true, changes: db.listKbChanges(Number(url.searchParams.get('limit')) || 20) });
});

/* POST /api/admin/kb/food —— 改一条食物数据（逐字段留痕） */
route('POST', /^\/api\/admin\/kb\/food$/, async (req, res, m, url) => {
  const me = requireAdmin(req, res, url); if (!me) return;
  let body;
  try { body = await readBody(req, 16 * 1024); } catch (e) { return bad(res, e.message); }
  const id = String(body.id || '').trim();
  if (!id) return bad(res, '缺少 id');
  const patch = {};
  for (const c of db.FOOD_EDIT_COLS) if (body[c] !== undefined) patch[c] = body[c];
  if (!Object.keys(patch).length) return bad(res, '没有可改的字段（' + db.FOOD_EDIT_COLS.join(' / ') + '）');
  const r = db.updateFood(id, patch, me.uid);
  if (r.error) return bad(res, r.error);
  /* 改完立刻回跑一次模型自检：如果这一改把锁定基准改坏了，
     前端会当场看到 baseline_ok:false —— 能改，但改坏了藏不住。 */
  json(res, 200, {
    ok: true, changed: r.changed, food: r.food,
    baseline_ok: modelBaselineOk(),
    baseline: model.BASELINE.map(b => b.peak),
    note: '改动已写入 kb_changes 留痕。',
  });
});

/* 导出：把库倒成可直接执行的 SQLite 脚本 */
/* 导出用的列：meals.uid 是「这条记录属于哪个账号」的内部关联键。
   一旦跟着导出走，匿名餐盘记录就能被还原成「某个账号吃过什么」——
   所以导出时一律剔除（表结构里保留该列，只是不导出它的值，INSERT 时回落成默认值 0=访客）。
   其余表没有这个列，原样导出。 */
const EXPORT_HIDE = { meals: ['uid'] };
function exportCols(d, t) {
  const all = d.prepare('PRAGMA table_info(' + t + ')').all().map(c => c.name);
  const hide = EXPORT_HIDE[t] || [];
  return all.filter(c => hide.indexOf(c) < 0);
}
function exportRows(d, t) {
  return d.prepare('SELECT ' + exportCols(d, t).join(', ') + ' FROM ' + t).all();
}

route('GET', /^\/api\/export\/sql$/, (req, res) => {
  const d = db.open();
  const L = [
    '-- 你的血糖过山车 · 服务端数据库导出',
    '-- 导出日期（天粒度）：' + db.day() + '　知识库版本：' + db.KB_VERSION,
    '-- 用法：sqlite3 tangheng.db < 本文件',
    '-- 建表语句与 后端/schema.sql 完全一致；账号表（users / sessions）只建结构，不导出数据。',
    '-- meals 的 uid 列（记录属于哪个账号）刻意不导出，还原进来一律是 0（访客）。', '',
    fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'), '',
  ];
  const val = v => v === null || v === undefined ? 'NULL' : (typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");
  for (const t of db.TABLES) {
    const rows = exportRows(d, t);
    L.push('-- ========== ' + t + '（' + rows.length + ' 行） ==========');
    for (const r of rows) {
      const cols = Object.keys(r);
      L.push('INSERT INTO ' + t + ' (' + cols.join(', ') + ') VALUES (' + cols.map(c => val(r[c])).join(', ') + ');');
    }
    L.push('');
  }
  send(res, 200, L.join('\n'), 'application/sql');
});

route('GET', /^\/api\/export\/csv$/, (req, res) => {
  const rows = db.open().prepare('SELECT * FROM foods ORDER BY gl DESC').all();
  const cols = Object.keys(rows[0] || {});
  const cell = v => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const csv = [cols.join(',')].concat(rows.map(r => cols.map(c => cell(r[c])).join(','))).join('\r\n');
  send(res, 200, '\ufeff' + csv, 'text/csv');
});

route('GET', /^\/api\/export\/json$/, (req, res) => {
  const d = db.open(), tables = {};
  for (const t of db.TABLES) tables[t] = exportRows(d, t);   // 同上：uid 不外泄
  json(res, 200, {
    ok: true, app: '你的血糖过山车', source: 'server-sqlite',
    kb_version: db.KB_VERSION, exported_at: db.day(), tables,
  });
});

/* GET /api/openapi —— 自描述，方便评委/答辩现场核接口 */
route('GET', /^\/api\/openapi$/, (req, res) => {
  json(res, 200, {
    ok: true, service: SERVICE, api_version: API_VERSION,
    db: { engine: db.ENGINE === 'sqlite' ? 'SQLite (node:sqlite)' : db.ENGINE, ready: db.ENGINE === 'sqlite',
          file: path.basename(db.DB_FILE), schema_file: 'schema.sql', tables: db.TABLES },
    endpoints: [
      { method: 'GET',  path: '/api/health',            desc: '健康检查 + 表行数 + 模型自检（前端靠它判断在线/本地）' },
      { method: 'GET',  path: '/api/model',             desc: '模型参数与四个基准峰值（服务端现算），供前端核对两边模型是否一致' },
      { method: 'GET',  path: '/api/foods',             desc: '食物库查询，支持 src / cat / gl_min / q / sort / limit / offset' },
      { method: 'GET',  path: '/api/foods/:id',         desc: '单个食物' },
      { method: 'GET',  path: '/api/sources',           desc: '数据来源字典' },
      { method: 'GET',  path: '/api/hacks',             desc: '十条控糖窍门' },
      { method: 'POST', path: '/api/meals',             desc: '提交一顿饭 → 服务端重算峰值并落库（不信任前端传值）' },
      { method: 'GET',  path: '/api/meals/stats',       desc: '同款吃法聚合（meal_stats 视图）' },
      { method: 'GET',  path: '/api/meals/stats/:sig',  desc: '指定吃法的聚合' },
      { method: 'GET',  path: '/api/crowd',             desc: '大家的账：主食下肚在第一个 vs 最后一个的平均峰值与降幅' },
      { method: 'GET',  path: '/api/footprints',        desc: '学习足迹排行' },
      { method: 'POST', path: '/api/footprints/hit',    desc: '记一次学习足迹命中' },
      { method: 'POST', path: '/api/auth/register',     desc: '注册（可选登录）：只要用户名 + 口令，不要邮箱 / 手机号' },
      { method: 'POST', path: '/api/auth/login',        desc: '登录，返回 Bearer 令牌' },
      { method: 'POST', path: '/api/auth/logout',       desc: '退出登录，撤销当前令牌' },
      { method: 'GET',  path: '/api/auth/me',           desc: '当前登录态（未登录也回 200）' },
      { method: 'GET',  path: '/api/me/meals',          desc: '我的记录：仅返回当前登录者自己的餐盘记录（需登录）' },
      { method: 'GET',  path: '/api/admin/overview',    desc: '运营看板：全站聚合统计（需管理员）' },
      { method: 'GET',  path: '/api/admin/meals',       desc: '按账号看记录明细，uid 可选，默认不含预置演示数据（需管理员）' },
      { method: 'GET',  path: '/api/admin/kb/changes',  desc: '知识库改动留痕（需管理员）' },
      { method: 'POST', path: '/api/admin/kb/food',     desc: '修改一条食物数据，逐字段留痕（需管理员）' },
      { method: 'GET',  path: '/api/export/sql|csv|json', desc: '导出全库（刻意不含账号表数据）' },
    ],
    privacy: PRIVACY,
  });
});

/* 首页直接给应用本体（同源打开就没有跨域问题） */
route('GET', /^\/(index\.html|app\.html)?$/, (req, res) => {
  try {
    send(res, 200, fs.readFileSync(APP_HTML), 'text/html');
  } catch (e) {
    send(res, 500, '找不到应用本体。\n服务端找过这些位置：\n  ' +
      [path.join(__dirname, '..'), __dirname, path.join(__dirname, '..', '作品本体')]
        .map(d => APP_NAMES.map(n => path.join(d, n)).join('\n  ')).join('\n  ') +
      '\n把 你的血糖过山车.html 放到 后端/ 的上一级目录即可（与 server.js 的相对位置不要变）。\n',
      'text/plain');
  }
});

/* ---------------- 启动 ---------------- */
function createServer() {
  // 建库失败也必须把服务起起来：页面得能打开，/api/health 得能如实报错。
  try {
    db.ensureSchema();
    db.seedIfEmpty();
    db.bumpStat('visits', 1);
    if (ensureDemoAdmin()) console.log('  ℹ️  已建演示管理员账号：admin / admin123（本地演示用，请自行改口令）');
  } catch (e) {
    console.log('  ⚠️  服务端数据库不可用：' + String(e && e.message || e));
    console.log('     页面照常提供，前端会自动退回浏览器内置数据库。');
  }

  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, '');
    const url = new URL(req.url, 'http://' + (req.headers.host || HOST));
    const p = url.pathname;
    for (const r of ROUTES) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(p);
      if (!m) continue;
      try { await r.handler(req, res, m, url); }
      catch (e) { json(res, 500, { ok: false, error: String(e && e.message || e) }); }
      return;
    }
    bad(res, 'no such endpoint: ' + req.method + ' ' + p + '（见 /api/openapi）', 404);
  });
}

if (require.main === module) {
  const srv = createServer();
  /* 2026-10-18 加：端口被占用时给一句人话，而不是甩一串 EADDRINUSE 堆栈。
     现场演示时 8787 被别的程序占着是很常见的（另一个 Node 服务、
     上一轮没关的服务、某些代理软件都会），原来直接崩掉，
     评委只看到一片红字，不知道该怎么办。 */
  srv.on('error', (e) => {
    if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES')) {
      console.log('');
      console.log('  [X] 端口 ' + PORT + ' 被占用了，服务没能启动。');
      console.log('');
      console.log('      常见原因：上一次的服务没关（在本窗口按 Ctrl + C），');
      console.log('                或别的程序正在用这个端口。');
      console.log('');
      console.log('      两种解决办法：');
      console.log('        1. 先关掉占用它的程序，或在本窗口按 Ctrl + C 后重试；');
      console.log('        2. 换端口启动：set PORT=8899 && node server.js');
      console.log('           然后浏览器打开 http://127.0.0.1:8899/');
      console.log('');
      process.exit(1);
    }
    console.error('  [X] 服务启动失败：' + String(e && e.message || e));
    process.exit(1);
  });
  srv.listen(PORT, HOST, () => {
    let c = null;
    try { c = db.counts(); } catch (e) { c = null; }
    console.log('');
    console.log('  ' + SERVICE);
    console.log('  ------------------------------------------');
    console.log('  服务地址   http://' + HOST + ':' + PORT + '/');
    console.log('  应用本体   http://' + HOST + ':' + PORT + '/  （同源，无跨域）');
    console.log('  接口清单   http://' + HOST + ':' + PORT + '/api/openapi');
    console.log('  运行时     Node ' + process.version);
    console.log('  数据库     ' + (c ? db.DB_FILE : '不可用 —— ' + db.ENGINE_WHY));
    if (c) console.log('  表行数     ' + db.TABLES.map(t => t + ' ' + c[t]).join(' · '));
    console.log('  模型自检   ' + (modelBaselineOk() ? '✅ 与前端基准一致（8.34 / 7.79 / 7.30 / 5.46）' : '❌ 基准不一致'));
    console.log('  登录       可选（不登录照常使用）；账号 ' + (c ? db.sysCounts().users : 0) + ' 个，只存用户名 + 口令散列');
    console.log('  隐私       不记 IP、时间只到「天」；账号数据不参与导出');
    console.log('  ------------------------------------------');
    console.log('  停服务：Ctrl + C');
    console.log('');
  });
}

module.exports = { createServer, makeSig, modelBaselineOk, APP_HTML, APP_NAMES };
