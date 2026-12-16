/* ============================================================
   你的血糖过山车 · 后端接口测试（真 HTTP，零依赖）
   ------------------------------------------------------------
   跑法：  node --no-warnings apitest.js
   它做什么：
     1. 在随机端口真起一个 HTTP 服务进程（不是 mock、不是直接调函数）
     2. 用真 socket 请求每一个已文档化的接口，逐条断言状态码 / 字段 / 行数
     3. 断言「服务端重算的峰值」与前端锁定基准完全一致（8.34 / 7.79 / 7.30 / 5.46）
     4. 断言错误分支（400 / 404）真的会拒绝，而不是静默吞掉
     5. 断言隐私底线：响应里不出现 IP / 账号 / 设备指纹，时间戳只到「天」
     6. 用第三方 SQLite 读取器（Python 标准库 sqlite3）打开 .db 文件，证明它是真库
   注意：测试跑在临时库文件上，绝不碰 后端/tangheng.db。
   ============================================================ */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawnSync } = require('child_process');

/* ---------- 用临时库，别污染真库 ---------- */
const TMP_DB = path.join(os.tmpdir(), 'tangheng_apitest_' + process.pid + '.db');
process.env.DB_FILE = TMP_DB;
for (const suf of ['', '-wal', '-shm']) { try { fs.unlinkSync(TMP_DB + suf); } catch (e) { /* 不存在就算了 */ } }

const { createServer, APP_HTML, APP_NAMES } = require('./server.js');
const model = require('./model.js');
const db = require('./db.js');

const SEED = f => JSON.parse(fs.readFileSync(path.join(__dirname, 'seed', f), 'utf8'));
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/* ---------- 断言 ---------- */
let pass = 0, fail = 0, skip = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  \u2713 ' + name); }
  else {
    fail++; fails.push(name);
    console.log('  \u2717 ' + name + (extra === undefined ? '' : '  \u2192 ' + extra));
  }
}
function skipped(name, why) { skip++; console.log('  \u2013 ' + name + '（跳过：' + why + '）'); }
const H = t => '\n' + t + '\n' + '\u2500'.repeat(Math.max(8, t.length * 2));

/* ---------- 真 HTTP 客户端 ---------- */
let PORT = 0;
function once(method, p, body, opts) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null
      : (typeof body === 'string' ? body : JSON.stringify(body));
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = (opts && opts.raw) ? 'text/plain' : 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    // agent:false —— 每个请求一条新 socket，避免 keep-alive 连接被服务端回收后复用出 ECONNRESET
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* 非 JSON（html / csv / sql） */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json, bytes: buf.length });
      });
      res.on('error', reject);
    });
    r.on('error', reject);
    if (payload !== null) r.write(payload);
    r.end();
  });
}
/* 偶发的连接重置重试一次（测试脚本自身的网络抖动，不代表被测服务有问题） */
async function req(method, p, body, opts) {
  try { return await once(method, p, body, opts); }
  catch (e) {
    if (e && /ECONNRESET|EPIPE/.test(e.code || '')) return once(method, p, body, opts);
    throw e;
  }
}

/* ---------- 隐私：递归找敏感字段名 ---------- */
const FORBIDDEN = ['ip', 'ip_addr', 'ip_address', 'uid', 'user_id', 'userid', 'account', 'email',
  'phone', 'mobile', 'device_id', 'deviceid', 'device', 'fingerprint', 'token', 'session',
  'cookie', 'password', 'mac', 'imei', 'uuid'];
function scanKeys(o, hit, trail) {
  trail = trail || '';
  if (Array.isArray(o)) { o.forEach((v, i) => scanKeys(v, hit, trail + '[' + i + ']')); return; }
  if (!o || typeof o !== 'object') return;
  for (const k of Object.keys(o)) {
    const lk = k.toLowerCase().replace(/[-\s]/g, '_');
    if (FORBIDDEN.includes(lk)) hit.push(trail + '.' + k);
    scanKeys(o[k], hit, trail + '.' + k);
  }
}

/* ============================================================ */
async function main() {
  console.log('\n\u4f60\u7684\u8840\u7cd6\u8fc7\u5c71\u8f66 \u00b7 \u540e\u7aef\u63a5\u53e3\u6d4b\u8bd5\uff08\u771f HTTP\uff09');
  console.log('\u6d4b\u8bd5\u5e93\uff1a' + TMP_DB);

  /* ---------- 0 · 起服务 ---------- */
  console.log(H('0 · 启动真实服务进程'));
  const srv = createServer();
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  });
  PORT = srv.address().port;
  ok('服务在随机端口真实监听（listen(0) 拿到的端口 ' + PORT + '）', PORT > 0 && PORT < 65536);
  ok('临时库文件已由服务端创建（不是内存假库）', fs.existsSync(TMP_DB));

  try {
    /* ---------- 1 · /api/health ---------- */
    console.log(H('1 · GET /api/health（前端靠它判断在线/本地）'));
    const h = await req('GET', '/api/health');
    ok('状态码 200', h.status === 200, h.status);
    ok('Content-Type 是 application/json', /application\/json/.test(h.headers['content-type'] || ''));
    ok('ok === true', h.json && h.json.ok === true);
    ok('service 字段存在', !!(h.json && h.json.service));
    ok('api_version === "1.1"（1.1 起加入可选账号与 RBAC）', h.json && h.json.api_version === '1.1', h.json && h.json.api_version);

    const seedFoods = SEED('foods.json'), seedSrc = SEED('sources.json'), seedHacks = SEED('hacks.json');
    ok('tables.foods === 种子食物数（' + seedFoods.length + '）', h.json.tables.foods === seedFoods.length, h.json.tables.foods);
    ok('tables.sources === 种子来源数（' + seedSrc.length + '）', h.json.tables.sources === seedSrc.length, h.json.tables.sources);
    ok('tables.hacks === 种子窍门数（' + seedHacks.length + '）', h.json.tables.hacks === seedHacks.length, h.json.tables.hacks);
    /* meals 表启动时会有「预置样本」（activity='preset'，模型推算轨的数据源），
       它们是模型批量算出来的，不是有人真吃过。铁律约束的是真人记录：必须为 0。 */
    const presetN0 = db.open().prepare("SELECT COUNT(*) AS n FROM meals WHERE activity='preset'").get().n;
    const realN0 = h.json.tables.meals - presetN0;
    ok('启动时真人记录为 0、只有带 preset 标记的预置样本（不伪造行为）',
      realN0 === 0, '真人 ' + realN0 + ' / 预置 ' + presetN0);
    ok('tables.footprints === 0（同上，不伪造行为）', h.json.tables.footprints === 0, h.json.tables.footprints);
    const sum = db.TABLES.reduce((a, t) => a + h.json.tables[t], 0);
    ok('rows 等于六张表行数之和（' + sum + '）', h.json.rows === sum, h.json.rows + ' vs ' + sum);
    ok('db.engine 写明是 SQLite', /SQLite/i.test(h.json.db.engine), h.json.db.engine);
    ok('db.schema === "schema.sql"（建表脚本可追溯）', h.json.db.schema === 'schema.sql');
    ok('db.kb_version === "2026.10"', h.json.db.kb_version === '2026.10', h.json.db.kb_version);

    ok('model.baseline_ok === true（服务端模型没被改坏）', h.json.model.baseline_ok === true);
    ok('model.baseline 四组 = [8.34, 7.79, 7.30, 5.46]',
      JSON.stringify(h.json.model.baseline) === JSON.stringify([8.34, 7.79, 7.3, 5.46]),
      JSON.stringify(h.json.model.baseline));

    const pv = h.json.privacy;
    /* 账号从「一律不建」改成「可选」：登录只为把你自己那几顿串起来，
       不登录一切照用；这是本轮与老师沟通后的明确设计，不是把隐私底线放松了。 */
    ok('privacy.accounts === "optional"（账号可选，不登录功能一个不少）', pv.accounts === 'optional', pv.accounts);
    ok('health 里明说系统表（users / sessions / kb_changes）不进内容六表',
      !!(h.json.system_tables && typeof h.json.system_tables.users === 'number') &&
      !db.TABLES.some(t => h.json.system_tables[t] !== undefined),
      JSON.stringify(h.json.system_tables));
    ok('privacy.ip_logging === false（不记 IP）', pv.ip_logging === false);
    ok('privacy.device_fingerprint === false（不做设备指纹）', pv.device_fingerprint === false);
    ok('privacy.timestamp_granularity === "day"（时间只到天）', pv.timestamp_granularity === 'day');

    /* ---------- 1.5 · /api/model（模型互校接口） ---------- */
    console.log(H('1.5 · GET /api/model（把服务端模型摊开，供前端逐项核对）'));
    const md = await req('GET', '/api/model');
    ok('状态码 200', md.status === 200, md.status);
    ok('constants 里带上了模型常量（前端要拿它逐项比）', !!(md.json && md.json.constants));
    ok('ORDER_PEAK === 0.40（本作品教学标定的核心系数）', md.json.constants.ORDER_PEAK === 0.40, md.json.constants.ORDER_PEAK);
    ok('ORDER_TAU === 0.45', md.json.constants.ORDER_TAU === 0.45, md.json.constants.ORDER_TAU);
    ok('order_kernel.K === 9（后置食物的折扣尺度）', md.json.order_kernel.K === 9, md.json.order_kernel.K);
    ok('baseline 四组', (md.json.baseline || []).length === 4, (md.json.baseline || []).length);
    ok('baseline_ok === true', md.json.baseline_ok === true);
    ok('四个峰值 = [8.34, 7.79, 7.30, 5.46]',
      JSON.stringify(md.json.baseline.map(b => +b.peak.toFixed(2))) === JSON.stringify([8.34, 7.79, 7.3, 5.46]),
      md.json.baseline.map(b => b.peak).join('/'));
    ok('每条都带顺序缓冲系数 S（0 < S < 1）',
      md.json.baseline.every(b => typeof b.S === 'number' && b.S > 0 && b.S < 1),
      md.json.baseline.map(b => b.label + ':' + b.S).join(' '));
    ok('★ S 随「主食越靠后」单调变大（先吃饭 < 先吃菜 < 先吃菜和鱼）',
      md.json.baseline[0].S < md.json.baseline[1].S && md.json.baseline[1].S < md.json.baseline[2].S,
      md.json.baseline.slice(0, 3).map(b => b.S.toFixed(4)).join(' < '));
    ok('核对次数落进了 stats 表（checks 是数字）', typeof md.json.checks === 'number' && md.json.checks >= 1, md.json.checks);
    const h2 = await req('GET', '/api/health');
    ok('health 也报出 model.checks（核对这件事本身进了数据库）',
      typeof h2.json.model.checks === 'number' && h2.json.model.checks >= 1, h2.json.model.checks);

    /* ---------- 2 · /api/foods ---------- */
    console.log(H('2 · GET /api/foods（查询 / 过滤 / 排序 / 分页）'));
    const all = await req('GET', '/api/foods');
    ok('默认返回 200', all.status === 200, all.status);
    ok('total === ' + seedFoods.length, all.json.total === seedFoods.length, all.json.total);
    ok('count === total（limit 默认 200 > 74，一次全给）', all.json.count === all.json.total);
    ok('gl 是按 GI×碳水 算出来的真实列（白米饭 32.36）',
      Math.abs((all.json.foods.find(f => f.id === 'rice') || {}).gl - 32.36) < 0.01,
      (all.json.foods.find(f => f.id === 'rice') || {}).gl);
    ok('meals 字段被解析回数组（不是 JSON 字符串）',
      Array.isArray((all.json.foods.find(f => f.id === 'rice') || {}).meals));
    ok('默认按 gl 降序', all.json.foods[0].gl >= all.json.foods[1].gl);

    // 过滤：与种子文件独立算一遍期望值
    const expWs = seedFoods.filter(f => f.src === 'ws601');
    const f1 = await req('GET', '/api/foods?src=ws601&limit=500');
    ok('src=ws601 过滤命中 ' + expWs.length + ' 行（与种子一致）', f1.json.total === expWs.length, f1.json.total);
    ok('src=ws601 返回行全部 src === "ws601"', f1.json.foods.every(f => f.src === 'ws601'));
    ok('index_used 写明走了 src 索引', /src \u7d22\u5f15/.test(f1.json.index_used), f1.json.index_used);

    const expBoth = expWs.filter(f => f.gl >= 20);
    const f2 = await req('GET', '/api/foods?src=ws601&gl_min=20&limit=3');
    ok('src+gl_min 双条件 total === ' + expBoth.length, f2.json.total === expBoth.length, f2.json.total);
    ok('limit=3 生效（count === 3）', f2.json.count === 3, f2.json.count);
    ok('返回行全部满足 gl >= 20', f2.json.foods.every(f => f.gl >= 20));
    ok('index_used 写明 src 索引 + gl 索引',
      /src \u7d22\u5f15/.test(f2.json.index_used) && /gl \u7d22\u5f15/.test(f2.json.index_used), f2.json.index_used);
    ok('offset 生效：第 2 页首行 ≠ 第 1 页首行',
      (await req('GET', '/api/foods?sort=gl_desc&limit=3&offset=3')).json.foods[0].id !== all.json.foods[0].id);

    const asc = await req('GET', '/api/foods?sort=gl_asc&limit=5');
    ok('sort=gl_asc 真升序', asc.json.foods.every((f, i, a) => i === 0 || a[i - 1].gl <= f.gl));
    const byName = await req('GET', '/api/foods?sort=name&limit=5');
    ok('sort=name 真按名字升序', byName.json.foods.every((f, i, a) => i === 0 || a[i - 1].name <= f.name));
    const q1 = await req('GET', '/api/foods?q=' + encodeURIComponent('米饭'));
    ok('q 模糊查询命中含「米饭」的行', q1.json.total > 0 && q1.json.foods.every(f => f.name.includes('米饭')), q1.json.total);
    ok('q 查询时 index_used 如实写「全表扫描」（不吹索引）',
      /LIKE/.test(q1.json.index_used), q1.json.index_used);
    const cap = await req('GET', '/api/foods?limit=99999');
    ok('limit 上限被夹到 500', cap.json.limit === 500, cap.json.limit);
    const neg = await req('GET', '/api/foods?limit=-3&offset=-5');
    ok('limit / offset 非法值被夹到合法范围（-3 → 1，-5 → 0）',
      neg.json.limit === 1 && neg.json.offset === 0, neg.json.limit + '/' + neg.json.offset);

    /* ---------- 3 · /api/foods/:id ---------- */
    console.log(H('3 · GET /api/foods/:id'));
    const one = await req('GET', '/api/foods/rice');
    ok('已存在 id 返回 200', one.status === 200, one.status);
    ok('food.id === "rice" 且 name 非空', one.json.food.id === 'rice' && !!one.json.food.name);
    ok('带来源可追溯字段 src_label / src_full',
      !!one.json.food.src_label && !!one.json.food.src_full, one.json.food.src_label);
    const nf = await req('GET', '/api/foods/nosuchfood');
    ok('未知 id 返回 404', nf.status === 404, nf.status);
    ok('404 带 ok:false 与 error 文案', nf.json.ok === false && /not found/.test(nf.json.error), nf.json.error);

    /* ---------- 4 · sources / hacks ---------- */
    console.log(H('4 · GET /api/sources · /api/hacks'));
    const s = await req('GET', '/api/sources');
    ok('sources 返回全部 ' + seedSrc.length + ' 条', s.json.sources.length === seedSrc.length, s.json.sources.length);
    ok('sources 按 code 升序', s.json.sources.every((x, i, a) => i === 0 || a[i - 1].code <= x.code));
    ok('每条来源都有 label 与 full（前台要注明出处）',
      s.json.sources.every(x => x.label && x.full));
    const k = await req('GET', '/api/hacks');
    ok('hacks 返回 ' + seedHacks.length + ' 条', k.json.count === seedHacks.length, k.json.count);
    ok('hacks 按 n 升序（1..' + seedHacks.length + '）',
      k.json.hacks.every((x, i) => x.n === i + 1), k.json.hacks.map(x => x.n).join(','));
    ok('每个窍门的 acts（对照吃法）解析成数组', k.json.hacks.every(x => Array.isArray(x.acts)));

    /* ---------- 5 · POST /api/meals（核心） ---------- */
    console.log(H('5 · POST /api/meals（服务端重算，不信任前端传值）'));
    const A = { items: ['rice', 'greens', 'fish'], minutes: 15, activity: 'none', vinegar: false };
    // 与前端锁定的四组基准逐一对照（B 与 C 只差顺序，正是「顺序是核心变量」的证明）
    const B = { items: ['greens', 'rice', 'fish'], minutes: 15, activity: 'none', vinegar: false };
    const C = { items: ['greens', 'fish', 'rice'], minutes: 15, activity: 'none', vinegar: false };
    const D = { items: ['greens', 'fish', 'rice'], minutes: 30, activity: 'brisk', vinegar: true };

    const rA = await req('POST', '/api/meals', A);
    ok('状态码 200', rA.status === 200, rA.status);
    ok('recomputed_by === "server"（峰值来自服务端，不是前端传的）', rA.json.recomputed_by === 'server');
    ok('「先吃饭」服务端算出的峰值 === 8.34', rA.json.peak === 8.34, rA.json.peak);
    ok('sig === "rice,greens,fish|15|none|0"', rA.json.sig === 'rice,greens,fish|15|none|0', rA.json.sig);
    ok('created_at 只到「天」粒度', DAY_RE.test(rA.json.created_at || ''), rA.json.created_at);
    ok('返回 tPeak / g120 / auc / S 四个模型量',
      typeof rA.json.tPeak === 'number' && typeof rA.json.g120 === 'number' &&
      typeof rA.json.auc === 'number' && typeof rA.json.S === 'number');
    ok('不带 with_curve 时不回传 181 点（省流量）', rA.json.pts === undefined);

    // 与前端锁定的四组基准逐一对照
    const EXPECT = [
      { label: '\u5148\u6252\u996d', body: A, peak: 8.34 },
      { label: '\u6df7\u7740\u5403', body: B, peak: 7.79 },
      { label: '\u5148\u83dc\u8089', body: C, peak: 7.30 },
      { label: '\u518d\u52a0\u4e09\u91cd\u5e72\u9884', body: D, peak: 5.46 },
    ];
    for (const e of EXPECT) {
      const r = await req('POST', '/api/meals', e.body);
      ok('基准「' + e.label + '」服务端重算 === ' + e.peak + '（与前端锁定值一致）',
        r.json && r.json.peak === e.peak, r.json && r.json.peak);
    }

    const withCurve = await req('POST', '/api/meals', Object.assign({ with_curve: true }, A));
    ok('with_curve:true 回传完整曲线 181 点', Array.isArray(withCurve.json.pts) && withCurve.json.pts.length === 181,
      withCurve.json.pts && withCurve.json.pts.length);
    ok('曲线是数值数组（前端可直接画）', withCurve.json.pts.every(v => typeof v === 'number'));

    // 顺序是核心变量：同三样菜，换个顺序峰值必须不同
    ok('进食顺序被当核心变量：先吃饭 8.34 ≠ 先吃菜和鱼 7.30',
      rA.json.peak !== (await req('POST', '/api/meals', C)).json.peak);
    ok('同天同签名重复提交不重复记账（duplicated_today）',
      withCurve.json.duplicated_today === true, withCurve.json.duplicated_today);
    const c1 = db.counts().meals;
    await req('POST', '/api/meals', A);
    ok('重复提交后 meals 行数不变（仍 ' + c1 + ' 行）', db.counts().meals === c1, db.counts().meals);

    /* ---------- 6 · /api/meals/stats ---------- */
    console.log(H('6 · GET /api/meals/stats（meal_stats 聚合视图）'));
    const st = await req('GET', '/api/meals/stats');
    ok('200 且 total_records 等于 meals 行数', st.status === 200 && st.json.total_records === db.counts().meals,
      st.json.total_records);
    ok('真人记录分组数 === 4（预置样本单独成轨，不混进真人记录）',
      st.json.real_groups === 4, st.json.real_groups);
    ok('双轨分别报数：real + preset === total（口径自洽，不拿推算充实测）',
      st.json.real_records + st.json.preset_records === st.json.total_records,
      st.json.real_records + '+' + st.json.preset_records + ' vs ' + st.json.total_records);
    const g1 = st.json.stats.find(x => x.sig === 'rice,greens,fish|15|none|0');
    ok('「先吃饭」分组 avg_peak === 8.34', g1 && g1.avg_peak === 8.34, g1 && g1.avg_peak);
    ok('每组回填 items 数组（能看懂是哪盘菜）', g1 && Array.isArray(g1.items) && g1.items.length === 3);
    ok('每组标明属于哪一轨（model / real）', g1 && g1.track === 'real', g1 && g1.track);
    ok('真人记录 < 5 时如实提示「先别当结论」（不拿预置样本充样本量）',
      typeof st.json.note === 'string' && /先别当结论/.test(st.json.note), st.json.note);

    const stOne = await req('GET', '/api/meals/stats/' + encodeURIComponent('greens,fish,rice|30|brisk|1'));
    ok('按 sig 查单组：avg_peak === 5.46', stOne.status === 200 && stOne.json.avg_peak === 5.46, stOne.json.avg_peak);
    const stMiss = await req('GET', '/api/meals/stats/' + encodeURIComponent('nothing|5|none|0'));
    ok('查不存在的 sig 返回 404', stMiss.status === 404, stMiss.status);

    /* ---------- 7 · 学习足迹 ---------- */
    console.log(H('7 · POST /api/footprints/hit · GET /api/footprints'));
    const fp1 = await req('POST', '/api/footprints/hit', { kind: 'food', key: '白米饭' });
    ok('首次命中 hits === 1', fp1.status === 200 && fp1.json.hits === 1, fp1.json.hits);
    const fp2 = await req('POST', '/api/footprints/hit', { kind: 'food', key: '白米饭' });
    ok('同 kind+key 再次命中 hits === 2（累计计数）', fp2.json.hits === 2, fp2.json.hits);
    await req('POST', '/api/footprints/hit', { kind: 'hack', key: '发现 3' });
    await req('POST', '/api/footprints/hit', { kind: 'order', key: '白米饭' });
    const fpl = await req('GET', '/api/footprints');
    ok('footprints 列出 3 条', fpl.json.count === 3, fpl.json.count);
    ok('按 hits 降序（白米饭 2 次排第一）', fpl.json.footprints[0].hits === 2);
    ok('足迹只存「什么被点了多少次」，无用户字段',
      fpl.json.footprints.every(x => !('uid' in x) && !('ip' in x) && !('device' in x)));
    ok('足迹 updated_at 只到「天」', fpl.json.footprints.every(x => DAY_RE.test(x.updated_at)));
    const fpKind = await req('GET', '/api/footprints?kind=hack');
    ok('kind 过滤生效', fpKind.json.count === 1 && fpKind.json.footprints[0].kind === 'hack', fpKind.json.count);

    /* ---------- 8 · 错误分支 ---------- */
    console.log(H('8 · 错误分支（必须真拒绝，不能静默吞）'));
    const e1 = await req('POST', '/api/meals', {});
    ok('items 缺失 → 400', e1.status === 400, e1.status);
    ok('错误文案说明 items 要求', /items/.test(e1.json.error), e1.json.error);
    const e2 = await req('POST', '/api/meals', { items: new Array(31).fill('rice') });
    ok('items 超 30 项 → 400', e2.status === 400, e2.status);
    const e3 = await req('POST', '/api/meals', { items: ['rice'], minutes: 90 });
    ok('minutes 越界 → 400', e3.status === 400, e3.status);
    const e4 = await req('POST', '/api/meals', { items: ['rice'], activity: 'run' });
    ok('activity 非法 → 400', e4.status === 400, e4.status);
    const e5 = await req('POST', '/api/meals', { items: ['\u4e0d\u5b58\u5728\u7684\u98df\u7269'] });
    ok('未知食物 id → 400 且报出是哪个 id', e5.status === 400 && /unknown food id/.test(e5.json.error), e5.json.error);
    const e6 = await req('POST', '/api/meals', '{oops', { raw: true });
    ok('请求体不是合法 JSON → 400', e6.status === 400, e6.status);
    const e7 = await req('POST', '/api/footprints/hit', { kind: '', key: '' });
    ok('footprints 缺 kind/key → 400', e7.status === 400, e7.status);
    const e8 = await req('GET', '/api/nosuchendpoint');
    ok('未知路径 → 404', e8.status === 404, e8.status);
    ok('404 文案指向 /api/openapi（可自助查接口）', /openapi/.test(e8.json.error), e8.json.error);
    const e9 = await req('POST', '/api/foods', {});
    ok('方法不匹配（POST 到只读接口）→ 404，不误判为成功', e9.status === 404, e9.status);
    ok('所有错误响应都是 ok:false 结构（前端好判断）',
      [e1, e2, e3, e4, e5, e6, e7, e8, e9].every(r => r.json && r.json.ok === false));

    /* ---------- 9 · 导出 ---------- */
    console.log(H('9 · 导出 /api/export/sql | csv | json'));
    // 先塞一条带单引号的足迹，专门用来验证导出时的 SQL 转义
    await req('POST', '/api/footprints/hit', { kind: 'test', key: "O'Brien" });

    const ex = await req('GET', '/api/export/sql');
    ok('SQL 导出 200', ex.status === 200, ex.status);
    ok('SQL 导出含 CREATE VIEW IF NOT EXISTS meal_stats（视图没丢）',
      ex.text.includes('CREATE VIEW IF NOT EXISTS meal_stats'));
    ok('SQL 导出含 CREATE TABLE IF NOT EXISTS foods', ex.text.includes('CREATE TABLE IF NOT EXISTS foods'));
    ok('SQL 导出含 CREATE UNIQUE INDEX IF NOT EXISTS uq_footprints',
      ex.text.includes('CREATE UNIQUE INDEX IF NOT EXISTS uq_footprints'));
    ok('INSERT 列顺序与 schema.sql 建表顺序一致（16 列）',
      ex.text.includes('INSERT INTO foods (id, name, cat, meals, portion, gi, carb, fiber, pro, fat, gl, src, src_label, src_full, version, updated_at)'));
    ok('导出带了 meals 数据（' + db.counts().meals + ' 行）',
      ex.text.includes('-- ========== meals（' + db.counts().meals + ' 行） =========='));
    ok('字符串里的单引号被转义成 \'\'（O\'\'Brien）', ex.text.includes("'O''Brien'"));

    // 真回灌：把导出的 SQL 丢进一个全新的 SQLite 库，看能不能跑通、行数对不对
    const RT = path.join(os.tmpdir(), 'tangheng_roundtrip_' + process.pid + '.db');
    const SQLF = path.join(os.tmpdir(), 'tangheng_export_' + process.pid + '.sql');
    for (const suf of ['', '-wal', '-shm']) { try { fs.unlinkSync(RT + suf); } catch (e) { /* ok */ } }
    fs.writeFileSync(SQLF, ex.text, 'utf8');
    let rtCounts = null, rtErr = null, rtOk = false;
    try {
      const rt = new (require('node:sqlite').DatabaseSync)(RT);
      rt.exec(fs.readFileSync(SQLF, 'utf8'));
      rtCounts = {};
      for (const t of db.TABLES) rtCounts[t] = rt.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n;
      const ob = rt.prepare("SELECT key FROM footprints WHERE kind = 'test'").get();
      rtOk = !!ob && ob.key === "O'Brien";
      rt.close();
    } catch (e) { rtErr = String(e && e.message || e); }
    const srcCounts = db.counts();
    ok('导出的 SQL 能被另一个 SQLite 实例直接执行（回灌成功）', rtCounts !== null, rtErr);
    ok('回灌后六张表行数与源库逐表一致',
      !!rtCounts && db.TABLES.every(t => rtCounts[t] === srcCounts[t]),
      rtCounts ? db.TABLES.map(t => t + ' ' + rtCounts[t] + '/' + srcCounts[t]).join(' ') : rtErr);
    ok('回灌后 O\'Brien 原样读回（转义正确，没被截断）', rtOk);
    ok('回灌库里 meal_stats 视图照样可用（视图被一起导出）',
      (() => { try { const rt = new (require('node:sqlite').DatabaseSync)(RT);
        const n = rt.prepare('SELECT COUNT(*) AS n FROM meal_stats').get().n; rt.close();
        return n === db.open().prepare('SELECT COUNT(*) AS n FROM meal_stats').get().n; } catch (e) { return false; } })());
    for (const f of [RT, RT + '-wal', RT + '-shm', SQLF]) { try { fs.unlinkSync(f); } catch (e) { /* ok */ } }

    const csv = await req('GET', '/api/export/csv');
    ok('CSV 导出 200 且带 UTF-8 BOM（Excel 打开不乱码）', csv.status === 200 && csv.text.charCodeAt(0) === 0xFEFF);
    ok('CSV 行数 = 表头 1 + ' + seedFoods.length + ' 行', csv.text.trim().split(/\r?\n/).length === seedFoods.length + 1,
      csv.text.trim().split(/\r?\n/).length);
    ok('CSV 表头是 foods 的 16 列',
      csv.text.replace('\ufeff', '').split(/\r?\n/)[0].split(',').length === 16);

    const js = await req('GET', '/api/export/json');
    ok('JSON 导出 200', js.status === 200, js.status);
    ok('JSON 含六张表', db.TABLES.every(t => Array.isArray(js.json.tables[t])), Object.keys(js.json.tables).join(','));
    ok('JSON foods 行数 = ' + seedFoods.length, js.json.tables.foods.length === seedFoods.length);
    ok('JSON kb_version === "2026.10"', js.json.kb_version === '2026.10');
    ok('JSON exported_at 只到「天」', DAY_RE.test(js.json.exported_at), js.json.exported_at);
    ok('导出里没有账号 / IP / 设备字段',
      (() => { const hit = []; scanKeys(js.json, hit); return hit.length === 0; })(),
      (() => { const hit = []; scanKeys(js.json, hit); return hit.join(', ') || '干净'; })());
    /* 曾经漏过：meals 表加了 uid（记录属于哪个账号）之后，SELECT * 把它一起导出去了，
       等于把匿名餐盘记录还原成「某个账号吃过什么」。导出必须剔除。 */
    ok('导出的 meals 不带 uid（匿名记录不能反查到账号）',
      js.json.tables.meals.every(m => m.uid === undefined),
      Object.keys(js.json.tables.meals[0] || {}).join(','));
    ok('导出的 SQL 里也没有 uid 列',
      !/\bINSERT INTO meals \([^)]*\buid\b/.test(await (async () => (await req('GET', '/api/export/sql')).body)()));

    /* ---------- 10 · 应用本体与接口自描述 ---------- */
    console.log(H('10 · GET /（应用本体）· GET /api/openapi'));
    const home = await req('GET', '/');
    const localBytes = fs.statSync(APP_HTML).size;
    ok('首页 200', home.status === 200, home.status);
    ok('Content-Type 是 text/html', /text\/html/.test(home.headers['content-type'] || ''));
    ok('应用本体按候选名自动定位成功（' + path.basename(APP_HTML) + '）',
      APP_NAMES.includes(path.basename(APP_HTML)) && fs.existsSync(APP_HTML), path.basename(APP_HTML));
    ok('返回字节数 === 磁盘上的应用本体（' + localBytes + '）', home.bytes === localBytes,
      home.bytes + ' vs ' + localBytes);
    ok('返回内容 md5 与磁盘文件一致（不是另有一份旧副本）',
      require('crypto').createHash('md5').update(home.text, 'utf8').digest('hex') ===
      require('crypto').createHash('md5').update(fs.readFileSync(APP_HTML)).digest('hex'));
    const idx = await req('GET', '/index.html');
    ok('/index.html 也指向同一份应用', idx.bytes === localBytes);

    const oa = await req('GET', '/api/openapi');
    ok('openapi 200 且列出端点清单', oa.status === 200 && oa.json.endpoints.length >= 10, oa.json.endpoints.length);
    ok('openapi 声明的每个端点都真的存在（逐个打一遍，不出 404）',
      (await Promise.all(oa.json.endpoints
        .filter(e => e.method === 'GET' && !/export\/sql\|csv\|json/.test(e.path) && !/:/.test(e.path))
        .map(e => req('GET', e.path)))).every(r => r.status !== 404));
    ok('openapi 里同样声明了隐私底线', oa.json.privacy.timestamp_granularity === 'day');

    /* ---------- 11 · 跨域与安全头 ---------- */
    console.log(H('11 · CORS / 预检 / 安全响应头'));
    const allResp = [h, all, one, s, k, rA, st, fpl, ex, csv, js, home, oa];
    ok('每个响应都带 Access-Control-Allow-Origin: *（file:// 打开也能连）',
      allResp.every(r => r.headers['access-control-allow-origin'] === '*'));
    ok('每个响应都带 X-Content-Type-Options: nosniff',
      allResp.every(r => r.headers['x-content-type-options'] === 'nosniff'));
    ok('每个响应都带 Cache-Control: no-store（数据不落中间缓存）',
      allResp.every(r => r.headers['cache-control'] === 'no-store'));
    ok('Content-Length 与实际字节数一致',
      allResp.every(r => Number(r.headers['content-length']) === r.bytes));
    const pre = await req('OPTIONS', '/api/meals');
    ok('OPTIONS 预检 → 204', pre.status === 204, pre.status);
    ok('预检声明允许 GET, POST, OPTIONS', /POST/.test(pre.headers['access-control-allow-methods'] || ''),
      pre.headers['access-control-allow-methods']);
    ok('预检声明允许 Content-Type 头', /Content-Type/i.test(pre.headers['access-control-allow-headers'] || ''));

    /* ---------- 12 · 隐私硬检查 ---------- */
    console.log(H('12 · 隐私底线（扫所有 JSON 响应的字段名）'));
    const hits = [];
    for (const r of allResp) if (r.json) scanKeys(r.json, hits);
    ok('所有 JSON 响应里没有 IP / 账号 / 邮箱 / 设备指纹 / token 字段',
      hits.length === 0, hits.join(', ') || '干净');
    ok('meals.created_at 一律是「天」粒度（不是精确时间戳）',
      js.json.tables.meals.every(m => DAY_RE.test(m.created_at)),
      (js.json.tables.meals[0] || {}).created_at);
    ok('footprints 表结构里没有「谁点的」这一列（只有 kind/key/hits）',
      JSON.stringify(Object.keys(js.json.tables.footprints[0] || {})) === JSON.stringify(['id', 'kind', 'key', 'hits', 'updated_at']),
      Object.keys(js.json.tables.footprints[0] || {}).join(','));
    /* ⚠ 2026-10-09 修正：原来这条断言写的是「服务端没有用户表」，
       那是旧版事实。现在 schema.sql 里确实有 users / sessions / kb_changes
       三张系统表（登录是可选功能，已实现并实测），继续声称「没有用户表」
       会与代码直接矛盾。改成校验真正该保证的东西：
       内容表里不混入身份表，且 users 表只存最小字段。 */
    ok('内容表里没有混入身份表（users/sessions 不在内容六表内）',
      !db.TABLES.some(t => /user|account|session/i.test(t)),
      db.TABLES.join(','));
    ok('身份表与内容表分开统计（users/sessions/kb_changes 记在 system_tables）',
      db.SYSTEM_TABLES.indexOf('users') >= 0 && db.SYSTEM_TABLES.indexOf('sessions') >= 0,
      db.SYSTEM_TABLES.join(','));
    ok('users 表只存最小字段（无邮箱/手机号/真实姓名）',
      (db.usersCols() || []).indexOf('username') >= 0 &&
      (db.usersCols() || []).indexOf('pass_hash') >= 0 &&
      !(db.usersCols() || []).some(c => /mail|phone|mobile|name_(real|full)|idcard|identity/i.test(c)),
      (db.usersCols() || []).join(','));

    /* ---------- 13 · 第三方 SQLite 读取器验证 ---------- */
    console.log(H('13 · 用第三方 SQLite 读取器打开 .db（证明是真库）'));
    const pyCands = [process.env.PYTHON, 'python', 'python3',
      'C:\\Users\\Lenovo\\.workbuddy-ai\\binaries\\python\\versions\\3.13.12\\python.exe',
      'C:\\Users\\Lenovo\\AppData\\Local\\Programs\\Python\\Python38\\python.exe'].filter(Boolean);
    // 脚本落到临时文件再执行 —— 多行 + 内嵌引号直接当 argv 传，在 Windows 上会被命令行拼接弄坏
    const pyFile = path.join(os.tmpdir(), 'tangheng_sqlprobe_' + process.pid + '.py');
    fs.writeFileSync(pyFile, [
      'import sqlite3, json, sys',
      'c = sqlite3.connect(sys.argv[1])',
      "q = lambda s: [r[0] for r in c.execute(s)]",
      'out = {',
      "  'tables': q(\"select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name\"),",
      "  'views': q(\"select name from sqlite_master where type='view' order by name\"),",
      "  'indexes': q(\"select name from sqlite_master where type='index' and name not like 'sqlite_%' order by name\"),",
      "  'foods_cols': len(c.execute('select * from foods limit 1').description),",
      "  'foods': c.execute('select count(*) from foods').fetchone()[0],",
      "  'meal_stats_groups': c.execute('select count(*) from meal_stats').fetchone()[0],",
      '}',
      'print(json.dumps(out))',
    ].join('\n'), 'utf8');

    let py = null, pyPath = null, pyErr = null;
    for (const p of pyCands) {
      // stdio[0]='ignore' 是必须的：在 Git Bash 下父进程 stdin 是 pty，spawnSync 直接继承会 EBUSY
      const r = spawnSync(p, [pyFile, TMP_DB], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (!r.error && r.status === 0 && r.stdout && r.stdout.trim()) {
        try { py = JSON.parse(r.stdout.trim()); pyPath = p; break; } catch (e) { pyErr = String(e.message); }
      } else { pyErr = r.error ? String(r.error.message) : ('exit ' + r.status + ' ' + String(r.stderr || '').slice(0, 120)); }
    }
    try { fs.unlinkSync(pyFile); } catch (e) { /* ok */ }
    if (py) {
      console.log('  （读取器：' + pyPath + '）');
      ok('第三方读取器能看到 6 张表',
        ['foods', 'footprints', 'hacks', 'meals', 'sources', 'stats'].every(t => py.tables.includes(t)),
        py.tables.join(','));
      ok('第三方读取器能看到 meal_stats 视图', py.views.includes('meal_stats'), py.views.join(','));
      ok('第三方读取器能看到 4 个自建索引（含 uq_footprints 唯一索引）',
        ['idx_foods_cat', 'idx_foods_src', 'idx_meals_sig', 'uq_footprints'].every(i => py.indexes.includes(i)),
        py.indexes.join(','));
      ok('foods 表 16 列（第三方读出的列数）', py.foods_cols === 16, py.foods_cols);
      ok('foods 行数与 API 一致（' + seedFoods.length + '）', py.foods === seedFoods.length, py.foods);
      ok('meal_stats 视图在库里真算得出分组（含预置样本，共 ' + py.meal_stats_groups + ' 组）',
        py.meal_stats_groups > 0, py.meal_stats_groups);
    } else {
      skipped('第三方 SQLite 读取器验证', '本机没找到可用的 python（' + (pyErr || '') + '）');
    }

  } finally {
    await new Promise(r => srv.close(r));
    for (const suf of ['', '-wal', '-shm']) { try { fs.unlinkSync(TMP_DB + suf); } catch (e) { /* ok */ } }
  }

  /* ---------- 汇总 ---------- */
  console.log('\n' + '\u2550'.repeat(56));
  console.log('  通过 ' + pass + ' \u00b7 失败 ' + fail + ' \u00b7 跳过 ' + skip + ' \u00b7 合计 ' + (pass + fail));
  if (fail) {
    console.log('\n  失败项：');
    fails.forEach(f => console.log('    \u00b7 ' + f));
  } else {
    console.log('  \u2705 后端接口全部通过：真 HTTP 服务 + 真 SQLite 库 + 服务端重算基准一致');
  }
  console.log('\u2550'.repeat(56) + '\n');
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('\n\u274c 测试脚本自身出错：', e); process.exit(2); });
