/* ============================================================
   你的血糖过山车 · 数据库层（真 SQLite 磁盘库）
   ------------------------------------------------------------
   用 Node 22 内置的 node:sqlite（DatabaseSync），零 npm 依赖。
   建表语句直接读 后端/schema.sql —— 与浏览器端 IndexedDB 的库结构同构，
   也就是同一套表结构在「服务端 SQLite」和「浏览器 IndexedDB」两边各有一份实现。

   隐私底线（写进代码，不只是写在文档里）：
     · 内容表不存手机号 / IP / 设备指纹；meals.created_at 只到「天」（YYYY-MM-DD）
     · footprints 只存「什么被点了多少次」，不存谁点的
     · 登录为可选增强：users 只存「用户名 + 口令散列」，不存邮箱 / 手机号 / 真实姓名；
       不登录时 meals.uid = 0（访客），与账号无关。
     · 导出刻意不含 users / sessions —— 账号数据不随库导出。
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

/* 运行时能力探测：node:sqlite 要 Node ≥ 22.5。
   部署到云端沙箱时运行时不一定正好是 22.x，所以这里绝不能裸 require —— 
   裸 require 一旦失败，整个服务进程直接起不来，连页面都打不开。
   探测失败时 ENGINE='unavailable'：服务照常起、页面照常开，
   /api/health 如实报出来，前端会自动退回浏览器内置数据库。
   宁可如实说「服务端数据库不可用」，也不假装有库。 */
let DatabaseSync = null;
let ENGINE = 'sqlite';
let ENGINE_WHY = 'Node 内置 node:sqlite（真 SQLite 磁盘库）';
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  ENGINE = 'unavailable';
  ENGINE_WHY = '当前运行时 Node ' + process.version +
    ' 没有内置 node:sqlite（需要 22.5 以上），服务端数据库不可用；页面会自动退回浏览器内置数据库。';
}

const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'tangheng.db');
const SCHEMA_FILE = path.join(__dirname, 'schema.sql');
const SEED_DIR = path.join(__dirname, 'seed');
const KB_VERSION = '2026.10';
/* 模型只用来给预置样本算峰值（与前端同一套公式），不参与建库主流程 */
let model = null;
try { model = require('./model'); } catch (e) { model = null; }

let db = null;

function day(d) {
  const x = d || new Date(), p = n => String(n).padStart(2, '0');
  return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
}

function readJSON(f) {
  return JSON.parse(fs.readFileSync(path.join(SEED_DIR, f), 'utf8'));
}

function open() {
  if (db) return db;
  if (!DatabaseSync) throw new Error(ENGINE_WHY);
  db = new DatabaseSync(DB_FILE);
  /* 2026-10-18：journal_mode 从 WAL 改成 DELETE。
     原先用 WAL —— 本地读写更快，但 WAL 的数据先落在 `-wal` 旁路文件里，
     必须等 checkpoint 才并入主库。在云端托管环境（磁盘不持久、进程随时重启），
     旁路文件会随实例一起消失：写进去的用户与 session 看着成功（API 返回 200），
     下一个请求就查不到，于是线上表现为「注册能成功但一查记录就 401」。
     DELETE 模式每次提交直接写主库文件，是默认行为，在这套环境里才可靠。
     本地单进程读写的性能损失可以忽略，实测所有接口结果一致。 */
  try { db.exec('PRAGMA journal_mode = DELETE;'); } catch (e) { /* 用默认模式 */ }
  db.exec('PRAGMA synchronous = FULL;');   // 提交即落盘，避免重启丢数据
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

/* 建表：直接跑 schema.sql（CREATE TABLE / INDEX / VIEW 都是 IF NOT EXISTS，可重复执行）。
   老库可能已有 meals 但缺 uid，而 schema.sql 里又有 meals(uid) 的索引 —— 
   所以必须先补列、再建表，否则建索引会报 no such column: uid。 */
function ensureSchema() {
  const d = open();
  migrate(d);
  d.exec(fs.readFileSync(SCHEMA_FILE, 'utf8'));
  migrate(d);
}

/* 老库补列：schema.sql 用的是 IF NOT EXISTS，已存在的表不会补新列，
   所以这里显式检查 meals.uid 是否存在，缺了就用 ALTER TABLE 补上（不丢已有数据）。 */
function migrate(d) {
  try {
    const cols = d.prepare('PRAGMA table_info(meals)').all().map(c => c.name);
    if (!cols.includes('uid')) d.exec('ALTER TABLE meals ADD COLUMN uid INTEGER NOT NULL DEFAULT 0');
  } catch (e) { /* 表还不存在时 schema.sql 已建好，无需迁移 */ }
}

function isEmpty(table) {
  const r = open().prepare('SELECT COUNT(*) AS n FROM ' + table).get();
  return !r || r.n === 0;
}

/* 灌种子：只在表空时灌，不覆盖用户数据 */
function seedIfEmpty(force) {
  const d = open();
  const meta = readJSON('meta.json');
  const updatedAt = meta.dataUpdated || day();
  let seeded = [];

  if (force || isEmpty('foods')) {
    const foods = readJSON('foods.json');
    const st = d.prepare(`INSERT OR REPLACE INTO foods
      (id,name,cat,meals,portion,gi,carb,fiber,pro,fat,gl,src,src_label,src_full,version,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    d.exec('BEGIN');
    for (const f of foods) {
      st.run(f.id, f.name, f.cat, JSON.stringify(f.meal), f.portion,
        f.gi, f.carb, f.fiber, f.pro, f.fat, f.gl,
        f.src, f.src_label || '', f.src_full || '', KB_VERSION, updatedAt);
    }
    d.exec('COMMIT');
    seeded.push('foods ' + foods.length);
  }

  if (force || isEmpty('sources')) {
    const srcs = readJSON('sources.json');
    const st = d.prepare('INSERT OR REPLACE INTO sources (code,label,full) VALUES (?,?,?)');
    d.exec('BEGIN');
    for (const s of srcs) st.run(s.code, s.label, s.full);
    d.exec('COMMIT');
    seeded.push('sources ' + srcs.length);
  }

  if (force || isEmpty('hacks')) {
    const hacks = readJSON('hacks.json');
    const st = d.prepare(`INSERT OR REPLACE INTO hacks
      (n,title,summary,riddle,unlock_note,acts) VALUES (?,?,?,?,?,?)`);
    d.exec('BEGIN');
    for (const h of hacks) {
      st.run(h.n, h.t || '', h.d || '', h.riddle || '', h.unlockNote || '',
        JSON.stringify(h.acts || []));
    }
    d.exec('COMMIT');
    seeded.push('hacks ' + hacks.length);
  }

  /* 预置餐盘样本：部署版第一次打开时统计就有东西可算（与前端同一批餐盘、同一套模型）。
     判据用 stats.preset_meals，不用「meals 表是否为空」——
     曾经踩过：部署校验的浏览器先写进 9 条真人记录，meals 非空，
     预置样本就被整批跳过，线上「大家的账」只剩 9 条、基线薄得没法看。
     真人记录和预置样本是两件事，判据也必须分开。 */
  {
    const st = d.prepare("SELECT value FROM stats WHERE key='preset_meals'").get();
    const have = st && typeof st.value === 'number' ? st.value : 0;
    if (force || have <= 0) {
      const n = seedPresetMeals(updatedAt);
      if (n > 0) seeded.push('meals(preset) ' + n);
    }
  }

  // 状态计数：知识库版本戳（值用数字，与 schema.sql 的 REAL 口径一致）
  const setStat = d.prepare('INSERT INTO stats (key,value,updated_at) VALUES (?,?,?) ' +
    'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at');
  setStat.run('kb_version', 1, updatedAt);
  setStat.run('kb_foods', readJSON('foods.json').length, updatedAt);

  return seeded;
}

/* ---------- 预置餐盘样本 ----------
   20 个常见中式餐盘，每个把「下肚顺序」全排列一遍，逐条用 model.simulate() 真算峰值。
   打 activity='preset' 标记，界面上如实区分「预置样本」与「真人记录」。
   没有 model（理论上不会）或食物对不上时，宁可不写，也不写假数字。 */
const PRESET_PLATES = [
  { ids:['rice','greens','fish'],         m:15 },
  { ids:['rice','broccoli','pork'],       m:20 },
  { ids:['rice','tomato','egg'],          m:20 },
  { ids:['noodle','greens','beef'],       m:20 },
  { ids:['brownrice','spinach','chicken'], m:20 },
  { ids:['congee','cucumber','egg'],      m:12 },
  { ids:['mantou','greens','tofu'],       m:12 },
  { ids:['mifen','greens','beef'],        m:20 },
  { ids:['dumpling','cucumber','shrimp'], m:20 },
  { ids:['buckwheat','broccoli','chicken'], m:20 },
  { ids:['corn','greens','fish'],         m:25 },
  { ids:['sweetpot','spinach','egg'],     m:25 },
  { ids:['potato','cauliflower','beef'],  m:25 },
  { ids:['nuomi','greens','pork'],        m:15 },
  { ids:['bread_g','tomato','cheese'],    m:12 },
  { ids:['bread_w','cucumber','egg'],     m:10 },
  { ids:['oat_trad','greens','nuts'],     m:15 },
  { ids:['yam','broccoli','fish'],        m:30 },
  { ids:['rice','eggplant','chicken'],    m:30 },
  { ids:['rice','mushroom','tofu'],       m:20 },
];
function permuteAll(a) {
  if (a.length <= 1) return [a.slice()];
  const out = [];
  a.forEach((x, i) => {
    const rest = a.slice(0, i).concat(a.slice(i + 1));
    permuteAll(rest).forEach(p => out.push([x].concat(p)));
  });
  return out;
}
function setStatPreset(n, updatedAt) {
  try {
    open().prepare('INSERT INTO stats (key,value,updated_at) VALUES (?,?,?) ' +
      'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run('preset_meals', n, updatedAt || day());
  } catch (e) {}
}
function seedPresetMeals(updatedAt) {
  if (!model) return 0;
  const d = open();
  const have = d.prepare("SELECT COUNT(*) AS n FROM meals WHERE activity='preset'").get().n;
  // 已有预置样本：把计数补进 stats，让「灌没灌过」这个判据稳定下来，避免每次启动都白跑一遍
  if (have > 0) { setStatPreset(have, updatedAt); return 0; }
  const rows = [];
  PRESET_PLATES.forEach(pl => {
    const chk = model.mealFromIds(pl.ids);
    if (!chk || chk.error || !chk.meal || chk.meal.length !== pl.ids.length) return;  // 食物对不上就跳过这一盘
    permuteAll(pl.ids).forEach(ids => {
      const got = model.mealFromIds(ids);
      if (!got || got.error) return;
      const arr = got.meal;
      const r = model.simulate(arr, { mealMinutes: pl.m, activity: 'none', vinegar: false });
      if (!r || !isFinite(r.peak)) return;
      rows.push({
        sig: ids.join(',') + '|' + pl.m + '|preset|0',
        items: JSON.stringify(ids),
        minutes: pl.m, activity: 'preset', vinegar: 0,
        peak: +r.peak.toFixed(2), g120: +r.g120.toFixed(2), auc: +r.auc.toFixed(2),
        created_at: day(new Date(Date.now() - (rows.length % 30) * 86400000)),
      });
    });
  });
  if (!rows.length) return 0;
  const st = d.prepare(`INSERT INTO meals (sig,items,minutes,activity,vinegar,peak,g120,auc,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  d.exec('BEGIN');
  for (const r of rows) {
    st.run(r.sig, r.items, r.minutes, r.activity, r.vinegar, r.peak, r.g120, r.auc, r.created_at);
  }
  d.exec('COMMIT');
  setStatPreset(rows.length, updatedAt);
  return rows.length;
}

function bumpStat(key, by) {
  const d = open();
  const r = d.prepare('SELECT value FROM stats WHERE key=?').get(key);
  const v = (r && typeof r.value === 'number' ? r.value : 0) + (by == null ? 1 : by);
  d.prepare('INSERT INTO stats (key,value,updated_at) VALUES (?,?,?) ' +
    'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
    .run(key, v, day());
  return v;
}

/* 内容表（对前端可见、参与导出）；账号表单独列，不参与导出 */
const TABLES = ['foods', 'sources', 'hacks', 'meals', 'footprints', 'stats'];
const SYSTEM_TABLES = ['users', 'sessions', 'kb_changes'];

/* users 表的实际列名。导出给 apitest.js 做「只存最小字段」的断言 ——
   「不存邮箱 / 手机号」这种隐私承诺，应该由机器可查的列清单来背书，
   而不是靠文档里写一句话。表还没建时返回空数组。 */
function usersCols() {
  try {
    return open().prepare('PRAGMA table_info(users)').all().map(c => c.name);
  } catch (e) { return []; }
}

function counts() {
  const d = open(), o = {};
  for (const t of TABLES) o[t] = d.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n;
  return o;
}
function sysCounts() {
  const d = open(), o = {};
  for (const t of SYSTEM_TABLES) {
    try { o[t] = d.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n; } catch (e) { o[t] = 0; }
  }
  return o;
}

/* 餐盘记录：同一用户、同一天、同一签名只记一次（与浏览器端一致）。
   uid=0 表示访客（未登录）—— 去重键带上 uid，避免不同用户的相同一餐互相顶掉。 */
function logMeal(row) {
  const d = open();
  const uid = Number(row.uid) || 0;
  const dup = d.prepare('SELECT id FROM meals WHERE uid=? AND sig=? AND created_at=?')
    .get(uid, row.sig, row.created_at);
  // 回传 created_at，让接口响应本身就能被验证「时间只到天」
  if (dup) return { id: dup.id, duplicated: true, created_at: row.created_at };
  const r = d.prepare(`INSERT INTO meals
    (uid,sig,items,minutes,activity,vinegar,peak,g120,auc,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    uid, row.sig, row.items, row.minutes, row.activity, row.vinegar,
    row.peak, row.g120, row.auc, row.created_at);
  bumpStat('curves', 1);
  return { id: Number(r.lastInsertRowid), duplicated: false, created_at: row.created_at };
}

/* 某个用户的记录（「我的记录」）：按天倒序、同天按写入倒序 */
/* 只列「这个人真做过的」记录：排除预置演示样本（activity='preset'）。
   ⚠ 2026-10-09 修复：那120 条preset 是 seedPresetMeals() 生成的演示数据
     （20 个餐盘 × 下肚顺序全排列，日期也是算出来的），不是用户做的。
     原来这里只按 uid 过滤，preset 的 uid 也是 0（访客），
     于是「我的记录」把整批演示数据当成了用户的实验。
     activity 是 TEXT NOT NULL（实测无 NULL），直接 <> 'preset' 即可，
     不需要 COALESCE。
     ⚠ 保留 uid 过滤（只看本人）、ORDER BY（按时间倒序）与 LIMIT（分页）。 */
function listUserMeals(uid, limit) {
  return open().prepare(
    'SELECT id, sig, items, minutes, activity, vinegar, peak, g120, auc, created_at ' +
    "FROM meals WHERE uid=? AND activity <> 'preset' " +
    'ORDER BY created_at DESC, id DESC LIMIT ?'
  ).all(Number(uid) || 0, Math.min(200, Math.max(1, Number(limit) || 50)));
}
/* 真实总条数 —— 「我试过的 N 顿」里的 N 得是全部，不是「这次取回来几条」 */
/* 「我试过的 N 顿」里的 N 也必须排除 preset ——
   否则列表过滤了、计数没过滤，界面上会出现「共 0 条但显示 120」的矛盾。
   判据与 listUserMeals 保持完全一致。 */
function countUserMeals(uid) {
  return open().prepare(
    "SELECT COUNT(*) AS n FROM meals WHERE uid=? AND activity <> 'preset'"
  ).get(Number(uid) || 0).n;
}

/* ---------------- 管理员的「按账号看记录」 ----------------
   这是全站唯一一处能看到「谁吃了什么」的地方，所以口径写死在这里：
     · 只回用户名 —— 用户自己填的那个。手机号 / 邮箱 / 真名 / IP / 设备指纹从来就没存过。
     · 预置的演示数据（activity='preset'）默认排除，免得把造出来的数据当成真人在用。
     · uid 不传 = 看全部；传了就只看那一个账号。 */
function listAllMeals(opts) {
  const o = opts || {};
  const limit = Math.min(200, Math.max(1, Number(o.limit) || 50));
  const d = open();
  const where = [];
  const args = [];
  if (o.uid !== undefined && o.uid !== null && o.uid !== '') {
    where.push('m.uid = ?'); args.push(Number(o.uid) || 0);
  }
  if (!o.includePreset) where.push("m.activity <> 'preset'");
  const w = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  const rows = d.prepare(
    'SELECT m.id, m.uid, m.items, m.minutes, m.activity, m.vinegar, m.peak, m.g120, m.auc, m.created_at, ' +
    'COALESCE(u.username, ?) AS username ' +
    'FROM meals m LEFT JOIN users u ON u.id = m.uid ' + w +
    ' ORDER BY m.created_at DESC, m.id DESC LIMIT ?'
  ).all('访客', ...args, limit);
  const total = d.prepare('SELECT COUNT(*) AS n FROM meals m ' + w).get(...args).n;
  return { rows, total };
}
/* 账号清单 + 每人记了几顿（给管理员那个下拉用）。uid=0 是访客，单独算一份。 */
function listUsersWithMeals() {
  const d = open();
  const users = d.prepare(
    'SELECT u.id, u.username, u.role, u.created_at, ' +
    '(SELECT COUNT(*) FROM meals m WHERE m.uid = u.id AND m.activity <> ?) AS meals ' +
    'FROM users u ORDER BY u.id'
  ).all('preset');
  const guest = d.prepare("SELECT COUNT(*) AS n FROM meals WHERE uid = 0 AND activity <> 'preset'").get().n;
  return { users, guest };
}

/* ---------------- 可选登录：用户与会话 ---------------- */
function createUser(username, passHash, role) {
  const r = open().prepare('INSERT INTO users (username, pass_hash, role, created_at) VALUES (?,?,?,?)')
    .run(username, passHash, role || 'user', day());
  return Number(r.lastInsertRowid);
}
function findUserByName(username) {
  return open().prepare('SELECT id, username, pass_hash, role, created_at FROM users WHERE username=?').get(username);
}
function countUsers() {
  return open().prepare('SELECT COUNT(*) AS n FROM users').get().n;
}
function createSession(token, uid, expiresAt) {
  open().prepare('INSERT INTO sessions (token, uid, created_at, expires_at) VALUES (?,?,?,?)')
    .run(token, uid, day(), expiresAt);
}
function getSession(token) {
  const r = open().prepare('SELECT token, uid, created_at, expires_at FROM sessions WHERE token=?').get(token);
  if (!r) return null;
  if (r.expires_at < day()) { deleteSession(token); return null; }   // 过期即失效
  return r;
}
function deleteSession(token) {
  open().prepare('DELETE FROM sessions WHERE token=?').run(token);
}
function purgeExpiredSessions() {
  try { open().prepare('DELETE FROM sessions WHERE expires_at < ?').run(day()); } catch (e) { /* 忽略 */ }
}

/* ---------------- 管理员：运营看板 + 知识库维护（都留痕） ---------------- */

/* 全站匿名统计：只看聚合，不看个人明细 */
function overviewStats() {
  const d = open();
  const one = sql => { try { const r = d.prepare(sql).get(); return r ? r.n : 0; } catch (e) { return 0; } };
  const total = one('SELECT COUNT(*) AS n FROM meals');
  const real = one("SELECT COUNT(*) AS n FROM meals WHERE activity <> 'preset'");
  const users = one('SELECT COUNT(*) AS n FROM users');
  const visits = d.prepare("SELECT value FROM stats WHERE key='visits'").get();
  /* 每日记录趋势（真人记录，近 14 天） */
  const byDay = d.prepare(
    "SELECT created_at AS d, COUNT(*) AS n FROM meals WHERE activity <> 'preset' " +
    "GROUP BY created_at ORDER BY created_at DESC LIMIT 14").all();
  /* 被查得最多的食物（从餐盘记录里统计） */
  let hotFoods = [];
  try {
    hotFoods = d.prepare(
      "SELECT f.name AS name, f.cat AS cat, COUNT(*) AS n FROM meals m " +
      "JOIN json_each(m.items) je JOIN foods f ON f.id = je.value " +
      "GROUP BY je.value ORDER BY n DESC LIMIT 8").all();
  } catch (e) { hotFoods = []; }
  /* 学习足迹排行 */
  const hotHacks = d.prepare('SELECT kind, key, hits FROM footprints ORDER BY hits DESC LIMIT 8').all();
  return {
    records: { total, real, preset: total - real },
    users, visits: visits ? visits.value : 0,
    kb: { foods: one('SELECT COUNT(*) AS n FROM foods'), sources: one('SELECT COUNT(*) AS n FROM sources'), hacks: one('SELECT COUNT(*) AS n FROM hacks') },
    byDay, hotFoods, hotHacks,
  };
}

/* 知识库：可编辑字段白名单 */
const FOOD_EDIT_COLS = ['gi', 'carb', 'fiber', 'pro', 'fat', 'gl', 'src', 'src_label', 'src_full', 'version', 'updated_at'];

/* 改一条食物数据；逐字段留痕（谁改的、从什么改成什么） */
function updateFood(id, patch, uid) {
  const d = open();
  const before = d.prepare('SELECT * FROM foods WHERE id=?').get(id);
  if (!before) return { error: 'food not found: ' + id };
  const sets = [], args = [], changed = [];
  for (const c of FOOD_EDIT_COLS) {
    if (patch[c] === undefined) continue;
    const nv = (c === 'gi' || c === 'carb' || c === 'fiber' || c === 'pro' || c === 'fat' || c === 'gl')
      ? Number(patch[c]) : String(patch[c]);
    if (typeof nv === 'number' && !isFinite(nv)) return { error: '字段 ' + c + ' 不是合法数字' };
    if (String(nv) === String(before[c])) continue;
    sets.push(c + '=?'); args.push(nv);
    changed.push({ field: c, from: String(before[c]), to: String(nv) });
  }
  if (!sets.length) return { ok: true, changed: [], food: before };
  d.exec('BEGIN');
  try {
    d.prepare('UPDATE foods SET ' + sets.join(', ') + ' WHERE id=?').run(...args, id);
    const st = d.prepare('INSERT INTO kb_changes (uid,action,target,field,before_val,after_val,created_at) VALUES (?,?,?,?,?,?,?)');
    for (const c of changed) st.run(uid, 'update', 'foods:' + id, c.field, c.from, c.to, day());
    d.exec('COMMIT');
  } catch (e) { try { d.exec('ROLLBACK'); } catch (e2) {} return { error: String(e && e.message || e) }; }
  return { ok: true, changed, food: d.prepare('SELECT * FROM foods WHERE id=?').get(id) };
}

function listKbChanges(limit) {
  return open().prepare(
    'SELECT c.id, c.action, c.target, c.field, c.before_val, c.after_val, c.created_at, u.username ' +
    'FROM kb_changes c LEFT JOIN users u ON u.id = c.uid ORDER BY c.id DESC LIMIT ?'
  ).all(Math.min(100, Math.max(1, Number(limit) || 20)));
}

function setUserRole(username, role) {
  open().prepare('UPDATE users SET role=? WHERE username=?').run(role, username);
}

/* 学习足迹：UNIQUE(kind,key) 命中就 hits+1 */
function hitFootprint(kind, key) {
  const d = open();
  const now = day();
  const cur = d.prepare('SELECT id,hits FROM footprints WHERE kind=? AND key=?').get(kind, key);
  if (cur) {
    d.prepare('UPDATE footprints SET hits=hits+1, updated_at=? WHERE id=?').run(now, cur.id);
    return cur.hits + 1;
  }
  d.prepare('INSERT INTO footprints (kind,key,hits,updated_at) VALUES (?,?,1,?)').run(kind, key, now);
  return 1;
}

module.exports = {
  DB_FILE, KB_VERSION, TABLES, SYSTEM_TABLES, usersCols, ENGINE, ENGINE_WHY,
  open, ensureSchema, seedIfEmpty, counts, sysCounts, bumpStat, logMeal, hitFootprint, day,
  listUserMeals, countUserMeals, createUser, findUserByName, countUsers,
  listAllMeals, listUsersWithMeals,
  createSession, getSession, deleteSession, purgeExpiredSessions,
  overviewStats, updateFood, listKbChanges, setUserRole, FOOD_EDIT_COLS,
};
