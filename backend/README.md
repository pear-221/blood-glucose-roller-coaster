# 后端

Node.js HTTP 服务 + SQLite 磁盘库 + REST 接口，只用内置模块（`http`、`node:sqlite`），无 npm 依赖。要求 Node.js 22.5+。

前端离线优先：后端运行时页面切到在线模式，否则回落到浏览器 IndexedDB，功能相同，界面显示当前用的是哪种。

## 启动

```bash
cd backend
node --no-warnings server.js          # http://127.0.0.1:8787/
PORT=9000 node --no-warnings server.js # 指定端口
```

`start.cmd` 会检查 Node 版本并打开浏览器。`--no-warnings` 用于静音 `node:sqlite` 的实验特性警告。

| 地址 | 内容 |
|---|---|
| `/` | 应用本体 |
| `/api/openapi` | 接口清单 |
| `/api/health` | 健康检查：表行数、模型自检、隐私声明 |

## 文件

```
backend/
├─ start.cmd        启动脚本
├─ server.js        HTTP 服务与路由
├─ db.js            SQLite 建表、灌种子、读写、统计
├─ model.js         模型的服务端实现，与前端一致
├─ schema.sql       9 张表 + 1 视图 + 6 索引
├─ apitest.js       接口测试
├─ apilive.js       页面内的接口探针
├─ seed/            种子 JSON，启动时读它建库
│  ├─ foods.json      74 种食物
│  ├─ sources.json    来源字典
│  ├─ hacks.json      10 条控糖窍门
│  ├─ categories.json 分类与配色
│  └─ meta.json       数据版本
└─ README.md
```

`seed/` 是必需的：缺任何一个 JSON，启动会直接报错退出。数据库文件 `tangheng.db` 首次运行时生成，已加入 `.gitignore`。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康状态、表行数、模型自检 |
| GET | `/api/model` | 模型参数与四个基准峰值 |
| GET | `/api/foods` | 食物查询，支持 `src` `cat` `gl_min` `q` `sort` `limit` `offset` |
| GET | `/api/foods/:id` | 单个食物，含来源 |
| GET | `/api/sources` | 来源字典 |
| GET | `/api/hacks` | 控糖窍门 |
| POST | `/api/meals` | 提交一餐，服务端重算峰值并落库 |
| GET | `/api/meals/stats` | 同款吃法聚合 |
| GET | `/api/meals/stats/:sig` | 指定吃法聚合 |
| GET | `/api/crowd` | 主食在先 / 在后的平均峰值对比 |
| GET | `/api/footprints` | 学习足迹排行 |
| POST | `/api/footprints/hit` | 记录一次足迹 |
| POST | `/api/auth/register` | 注册，只需用户名与口令 |
| POST | `/api/auth/login` | 登录，返回 Bearer 令牌 |
| POST | `/api/auth/logout` | 退出 |
| GET | `/api/auth/me` | 当前登录态 |
| GET | `/api/me/meals` | 当前用户的记录，需登录 |
| GET | `/api/admin/overview` | 全站统计，需管理员 |
| GET | `/api/admin/meals` | 按账号查看记录，需管理员 |
| GET | `/api/admin/kb/changes` | 知识库改动记录，需管理员 |
| POST | `/api/admin/kb/food` | 修改食物数据，需管理员 |
| GET | `/api/export/sql` `/csv` `/json` | 导出全库，不含账号与会话表 |
| GET | `/api/openapi` | 接口清单 |

`POST /api/meals` 的请求体字段是 `items`（食物 id 数组，顺序即进食顺序）和 `mealMinutes`：

```bash
curl -X POST http://127.0.0.1:8787/api/meals \
  -H "Content-Type: application/json" \
  -d '{"items":["rice","greens","fish"],"mealMinutes":15,"activity":"none","vinegar":false}'
# → {"ok":true,"peak":8.34,...}
#   items 改为 ["greens","fish","rice"] → peak 7.30
```

测试：`node --no-warnings apitest.js`，真起服务、真发 HTTP，跑在临时库上，不动 `tangheng.db`。

## 模型

峰值由服务端计算，不接受前端传值。`model.js` 与前端 `index.html` 里的模型使用同一组常量和公式。`/api/health` 用四个固定样例自检两端是否一致：

| 吃法 | 峰值 mmol/L |
|---|---|
| 先吃饭 | 8.34 |
| 混着吃 | 7.79 |
| 先吃菜和鱼 | 7.30 |
| 三重干预 | 5.46 |

自检结果是 `baseline_ok`；改坏常量会让它变成 `false`。

输入只有食物列表（顺序即进食顺序）、各食物的 GI / 碳水 / 纤维 / 蛋白 / 脂肪、进食时长、餐后活动、是否喝醋。没有年龄、性别、体重参数。

- 顺序缓冲：统计每种碳水食物被吸收时胃里已有的纤维、蛋白、脂肪，同餐共食的按 `exp(-Δt/9min)` 衰减，按碳水负荷加权平均。
- 吸收：对数正态核 `exp(-(ln t - ln τ)² / 2σ²) / (tσ)`，幅度 `A = 0.075 × GI_eff × 碳水 / 100`。
- 清除：一阶消除 `dG/dt = 吸收 − k(G − G0)`，`k = 0.0130`。

常量：`G0=5.0` `A_SCALE=0.075` `K_BASE=0.0130` `SIGMA=0.46` `ORDER_PEAK=0.40` `ORDER_TAU=0.45` `VINEGAR_GI=0.55` `VINEGAR_TAU=1.12` `ACT_DECAY=55` `SIGMA_T_EXP=0.65`。

这是教学用的情景比较模型，数值是为教学标定的，不是人体实测。进餐顺序影响餐后血糖这一方向有文献支持（Shukla AP et al., *Diabetes Care*, 2015;38(7):e98），但模型不预测个人结果，不能用于诊断。

## 数据

74 种食物的 GI 与营养成分来自 `《中国食物成分表》第 6 版`（40 条）、`WS/T 601—2018`（23 条）、国际 GI 表（9 条），少数条目为同类估算或无碳水。来源逐条标注在 `seed/sources.json` 和页面底部。

种子数据从前端单文件导出，前端是唯一数据源。

## 隐私

- 账号可选，不登录也能用全部功能，记录只留在本机。
- `users` 表只存用户名和口令散列，不存邮箱、手机号、真实姓名。口令用 scrypt 加盐散列。
- 不存 IP、设备指纹、cookie 标识；时间只到天。
- 匿名只读聚合值，样本数低于阈值时不显示统计数字。
- 个人记录按令牌返回，`/api/admin/*` 单独校验管理员权限。
- 导出接口不含 `users` / `sessions` 表。
- 默认只监听 `127.0.0.1`；设 `PORT` 时绑 `0.0.0.0`，供云端反向代理使用。
- 演示账号 `admin / admin123` 首次启动时自动建立，公开部署前请改口令。

## 已知限制

- `node:sqlite` 是实验特性，要换成 `better-sqlite3` 改 `db.js` 顶部两行即可。
- 网页端不提供清库接口；重置服务端删 `tangheng.db` 后重启。
