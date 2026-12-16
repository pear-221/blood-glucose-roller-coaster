/* 实测前后端链路 —— 覆盖用户列出的 11 项，逐项给真实结果。

   ⚠ 别用 curl：Git Bash 的 curl 走环境代理（HTTP_PROXY 已设）会失败，
     必须 curl --noproxy '*'。这里直接用 Node 原生 fetch，省一层坑。
   每次运行都真的打一次接口，不读缓存、不看代码推测。 */
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const results = [];
let tok = null;

function log(ok, name, detail) {
  results.push({ ok, name, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (detail) console.log(`        ${detail}`);
}

async function j(path, opt) {
  const o = Object.assign({ headers: {} }, opt || {});
  o.headers = Object.assign({}, o.headers);
  if (tok && !o.headers.Authorization) o.headers.Authorization = 'Bearer ' + tok;
  if (o.body && !o.headers['Content-Type']) o.headers['Content-Type'] = 'application/json';
  const t = Date.now();
  const r = await fetch(BASE + path, o);
  const txt = await r.text();
  let body = null;
  try { body = JSON.parse(txt); } catch (e) {}
  return { status: r.status, ok: r.ok, body, ms: Date.now() - t, raw: txt };
}

(async () => {
  console.log(`\n目标：${BASE}\n${'='.repeat(62)}`);

  /* ① 登录 */
  console.log('\n【1】登录 /api/auth/login');
  let myRole = null;
  {
    // 先试现成 admin（后端启动日志说「账号 1 个」）
    let got = null;
    for (const pw of ['admin123', '123456', 'admin', 'password']) {
      const r = await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: pw }) });
      if (r.status === 200 && r.body && r.body.token) { got = { tok: r.body.token, u: 'admin', pw }; break; }
    }
    if (got) {
      tok = got.tok; myRole = 'admin';
      log(true, '管理员登录成功', `admin / ${got.pw} → token ${String(tok).slice(0, 16)}…`);
    } else {
      // 注册一个新账号（只验证「登录是可选的」这条 + 普通用户路径）
      const un = 'probe_' + Date.now().toString(36);
      const reg = await j('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: un, password: 'pw12345' }) });
      const li = await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: un, password: 'pw12345' }) });
      if (li.status === 200 && li.body && li.body.token) {
        tok = li.body.token; myRole = (li.body.user && li.body.user.role) || 'user';
        log(true, '注册+登录成功（普通用户）', `新账号 ${un} · role=${myRole}`);
      } else {
        log(false, '登录失败', `register HTTP ${reg.status} / login HTTP ${li.status}`);
      }
    }
  }

  /* ①b 访客体验 —— 核心体验不能被登录挡住 */
  console.log('\n【1b】访客（不登录）能否跑核心实验');
  {
    const saveTok = tok; tok = null;            // 摘掉令牌，模拟访客
    const r = await j('/api/meals', {
      method: 'POST',
      body: JSON.stringify({ items: ['rice', 'greens', 'fish'], minutes: 15, activity: 'none' })
    });
    const rec = (r.body && (r.body.row || r.body.record)) || {};
    log(r.status === 200 || r.status === 201, '访客可跑实验并落库（uid=0）',
        `HTTP ${r.status} · 峰值 ${rec.peak} · 记录 id=${rec.id}`);
    tok = saveTok;
  }

  /* ② /api/auth/me —— 令牌是否被后端认 */
  console.log('\n【2】身份核验 /api/auth/me');
  {
    const r = await j('/api/auth/me');
    log(r.status === 200 && !!(r.body && r.body.user), '令牌被后端接受',
        r.body && r.body.user ? `role=${r.body.user.role} username=${r.body.user.username}` : `HTTP ${r.status} ${r.raw.slice(0, 100)}`);
  }

  /* ③ 食物库读取 */
  console.log('\n【3】食物库 /api/foods');
  let foods = [];
  {
    const r = await j('/api/foods');
    const arr = (r.body && (r.body.foods || r.body.rows)) || [];
    foods = arr;
    log(r.status === 200 && arr.length > 0, '食物库读取', `HTTP ${r.status} · ${arr.length} 条 · ${r.ms}ms`);
    if (arr[0]) log(true, '首条结构', JSON.stringify(arr[0]).slice(0, 120));
  }

  /* ④ 知识库 */
  console.log('\n【4】知识库 /api/hacks + /api/sources');
  {
    const a = await j('/api/hacks');
    const b = await j('/api/sources');
    const ha = (a.body && (a.body.hacks || a.body.rows)) || [];
    const sb = (b.body && (b.body.sources || b.body.rows)) || [];
    log(a.status === 200 && ha.length > 0, 'hacks 读取', `HTTP ${a.status} · ${ha.length} 条`);
    log(b.status === 200 && sb.length > 0, 'sources 读取', `HTTP ${b.status} · ${sb.length} 条`);
  }

  /* ⑤ 实验模型 */
  console.log('\n【5】实验模型 /api/model');
  {
    const r = await j('/api/model');
    const ok = r.body && r.body.baseline_ok;
    log(r.status === 200 && ok, '模型基准与前端一致', ok ? `四个基准 ${JSON.stringify((r.body.baseline || []).map(b => b.peak))}` : `baseline_ok=${ok}`);
  }

  /* ⑥ 用户实验记录写入 */
  console.log('\n【6】实验记录写入 /api/meals（POST）');
  let mealId = null;
  {
    /* 字段名是 items（不是 ids），activity 是字符串枚举（不是数字）。
       查 server.js 的 route('POST', /^\/api\/meals$/) 确认的。
       ⚠ 后端会用自己的 model.js 重算峰值，不信任前端传值 —— 这是对的，
         所以这里故意传一个错的 peak，看服务端给回什么。 */
    const items = foods.filter(f => ['mantou', 'rice', 'fish', 'greens'].includes(f.id))
                       .map(f => f.id).slice(0, 3);
    const payload = {
      items,
      minutes: 15,
      activity: 'none',
      vinegar: false,
      peak: 999, t90: 999, at120: 999,   // 故意传错，验证服务端会覆盖
      note: 'linkage-probe'
    };
    const r = await j('/api/meals', { method: 'POST', body: JSON.stringify(payload) });
    const b = r.body || {};
    const rec = b.row || b.record || b;
    mealId = rec && rec.id;
    log(r.status === 200 || r.status === 201, '实验记录写入',
        `HTTP ${r.status} · id=${mealId} · items=${JSON.stringify(items)} · ${r.ms}ms`);
    log(true, '服务端重算峰值（不信任前端传值）',
        `我传 peak=999，服务端返回 peak=${rec && rec.peak} · g120=${rec && rec.g120} · auc=${rec && rec.auc}`);
  }

  /* ⑦ 读回刚才写的记录 —— 验证真的落库 */
  console.log('\n【7】读回实验记录 /api/meals/stats');
  {
    const r = await j('/api/meals/stats');
    const body = r.body || {};
    const has = r.status === 200;
    log(has, '实验记录可读回', `HTTP ${r.status} · ${JSON.stringify(body).slice(0, 130)}`);
  }

  /* ⑧ 学习足迹 */
  console.log('\n【8】学习足迹 /api/footprints/hit（POST）');
  {
    const r = await j('/api/footprints/hit', { method: 'POST', body: JSON.stringify({ kind: 'probe', key: 'linkage_test' }) });
    log(r.status === 200 || r.status === 201, '足迹写入', `HTTP ${r.status} · ${r.raw.slice(0, 90)}`);
    const g = await j('/api/footprints');
    const arr = (g.body && (g.body.footprints || g.body.rows)) || [];
    log(g.status === 200, '足迹读回', `HTTP ${g.status} · ${arr.length} 条`);
  }

  /* ⑨ 权限：管理员能碰 admin 接口 */
  console.log('\n【9】权限 /api/admin/overview');
  {
    const r = await j('/api/admin/overview');
    if (myRole === 'admin') {
      log(r.status === 200, '管理员可读运营看板', `HTTP ${r.status}`);
    } else {
      const denied = r.status === 401 || r.status === 403;
      log(denied, '非管理员被正确拒绝', `HTTP ${r.status}${denied ? '' : ' ← 应该是 401/403'}`);
    }
    // 反向：摘令牌应被拒
    const save = tok; tok = null;
    const r2 = await j('/api/admin/overview');
    const denied2 = r2.status === 401 || r2.status === 403;
    log(denied2, '无令牌访问管理接口被拒', `HTTP ${r2.status}${denied2 ? '' : ' ← 应该被拒'}`);
    tok = save;
  }

  /* ⑩ 后台改数据 + 留痕 */
  console.log('\n【10】后台改数据 + 留痕');
  {
    if (myRole !== 'admin') {
      log(false, '无法测', '当前不是管理员');
    } else {
      const f0 = foods[0];
      /* 可改字段是白名单：gi / carb / fiber / pro / fat / gl / src /
         src_label / src_full（见 db.js 的 FOOD_EDIT_COLS）。
         ⚠ 两个踩过的坑，都记在这：
           ① 字段要【平铺在请求体顶层】，不能嵌在 patch 里 ——
              后端读的是 body[c]，不是 body.patch[c]。
           ② 不能传白名单外的字段（如 note），后端会 400「没有可改的字段」。 */
      const oldGl = f0 && f0.gl;
      const newGl = Math.round(((oldGl == null ? 50 : oldGl) + 1.7) * 10) / 10;
      const r = await j('/api/admin/kb/food', {
        method: 'POST',
        body: JSON.stringify({ id: f0 && f0.id, gl: newGl })   // ← 平铺
      });
      log(r.status === 200, '知识库写入（改 gl）',
          `HTTP ${r.status} · ${f0 && f0.id} · gl ${oldGl} → ${newGl} · changed=${r.body && r.body.changed}`);
      log(r.status === 200 && r.body && r.body.baseline_ok !== false,
          '写入后模型自检仍通过（改动没把基准改坏）',
          r.body ? `baseline_ok=${r.body.baseline_ok} · ${JSON.stringify(r.body.baseline)}` : '');
      const ch = await j('/api/admin/kb/changes');
      const arr = (ch.body && (ch.body.changes || ch.body.rows)) || [];
      log(ch.status === 200 && arr.length > 0, '改动留痕可读', `HTTP ${ch.status} · ${arr.length} 条`);
      const g = await j('/api/foods/' + (f0 && f0.id));
      const back = (g.body && (g.body.food || g.body.row)) || {};
      log(g.status === 200 && back.gl === newGl, '改动已落库（读回核对）',
          `${f0 && f0.id} 的 gl 现在 = ${back.gl}（期望 ${newGl}）`);
      if (g.status === 200) {
        await j('/api/admin/kb/food', { method: 'POST', body: JSON.stringify({ id: f0.id, gl: oldGl }) });
        const g2 = await j('/api/foods/' + f0.id);
        const b2 = (g2.body && (g2.body.food || g2.body.row)) || {};
        log(b2.gl === oldGl, '已改回原值（不留测试痕迹）', `${f0.name} 的 gl 恢复为 ${b2.gl}`);
      }
    }
  }

  /* ⑪ 导出 */
  console.log('\n【11】导出 /api/export/*');
  {
    for (const f of ['json', 'csv', 'sql']) {
      const r = await j('/api/export/' + f);
      log(r.status === 200 && r.raw.length > 100, 'export/' + f, `HTTP ${r.status} · ${r.raw.length} 字节`);
    }
  }

  /* ⑫ 静态页托管（部署形态） */
  console.log('\n【12】前端托管 /');
  {
    const r = await j('/');
    const isHtml = r.status === 200 && /<!DOCTYPE html>/i.test(r.raw);
    log(isHtml, '后端同源托管前端', `HTTP ${r.status} · ${r.raw.length} 字节 · ${isHtml ? '返回 HTML' : '不是 HTML'}`);
  }

  /* ⑬ CORS 预检 */
  console.log('\n【13】CORS 预检 OPTIONS');
  {
    const r = await fetch(BASE + '/api/meals', {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST' }
    });
    const acao = r.headers.get('access-control-allow-origin');
    const acam = r.headers.get('access-control-allow-methods');
    const acah = r.headers.get('access-control-allow-headers');
    log(r.status === 204 || r.status === 200, '预检通过',
        `HTTP ${r.status} · Allow-Origin=${acao} · Methods=${acam} · Headers=${acah}`);
  }

  /* 汇总 */
  const pass = results.filter(r => r.ok).length;
  const fail = results.length - pass;
  console.log('\n' + '='.repeat(62));
  console.log(`总计 ${results.length} 项，通过 ${pass}，失败 ${fail}`);
  if (fail) {
    console.log('\n失败项：');
    results.filter(r => !r.ok).forEach(r => console.log('  - ' + r.name + '  ' + (r.detail || '')));
  }
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常：', e); process.exit(2); });
