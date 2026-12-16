-- ============================================================
-- 你的血糖过山车 · 后端数据模型（参考用）
-- 目标能力：A 群体对照曲线 / B 食物知识库上云 / C 学习足迹
-- 说明：WorkBuddy 云服务用的是 REST 式数据接口（非 SQL），本文件用于
--       把数据模型讲清楚，也是自建后端（Node + SQLite / Postgres）时可直接用的建表语句。
-- 隐私底线：
--   · 内容表（foods/sources/hacks/meals/footprints/stats）不存手机号、IP、设备指纹、精确时间戳；
--   · 登录是「可选增强」：users 表只存「用户名 + 口令散列」，不存邮箱 / 手机号 / 真实姓名；
--   · 不登录时 meals.uid = 0（访客），与账号无关；登录后记录才按 uid 归属。
-- ============================================================

-- ---------- B · 食物知识库（公开只读） ----------
CREATE TABLE IF NOT EXISTS foods (
  id          TEXT PRIMARY KEY,          -- 如 'rice'
  name        TEXT NOT NULL,             -- 白米饭
  cat         TEXT NOT NULL,             -- 主食 / 蔬菜 / 蛋白质 / 水果 / 饮料 / 零食
  meals       TEXT NOT NULL,             -- JSON 数组，如 ["正餐"] / ["早餐","加餐"]
  portion     TEXT NOT NULL,             -- 一碗 150g
  gi          REAL,                      -- 升糖指数。NULL = 几乎不含可利用碳水，GI 测不出／不适用
                                         -- ⚠ 不要写 0：0 会被读成「GI 等于零，吃下去不升糖」，是错的。
                                         --   纯蛋白/纯脂/无糖饮品这类条目一律存 NULL。
  carb        REAL NOT NULL,             -- 这一份的可利用碳水 (g)
  fiber       REAL NOT NULL,
  pro         REAL NOT NULL,
  fat         REAL NOT NULL,
  gl          REAL NOT NULL,             -- 升糖负荷（由模型口径算出，与前端一致）
  src         TEXT NOT NULL,             -- 来源代码：cn6 / ws601 / intl / est / zero
  src_label   TEXT NOT NULL,             -- 来源短标：成分表 6 版 / WS/T 601 / …
  src_full    TEXT NOT NULL,             -- 来源全称，用于「注明资料来源」
  version     TEXT NOT NULL,             -- 知识库版本号，前台要显示
  updated_at  TEXT NOT NULL              -- ISO 日期
);
CREATE INDEX IF NOT EXISTS idx_foods_cat ON foods(cat);
CREATE INDEX IF NOT EXISTS idx_foods_src ON foods(src);

-- 来源字典（前台「资料来源」区块直接读这张表）
CREATE TABLE IF NOT EXISTS sources (
  code        TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  full        TEXT NOT NULL
);

-- 控糖窍门（十窍门 + 每个窍门的两套对照吃法）
CREATE TABLE IF NOT EXISTS hacks (
  n           INTEGER PRIMARY KEY,       -- 1..10
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL,
  riddle      TEXT NOT NULL,
  unlock_note TEXT NOT NULL,
  acts        TEXT NOT NULL              -- JSON：两套对照吃法（含餐盘 id / 时长 / 活动 / 醋）
);

-- ---------- A · 餐盘记录（未登录时 uid=0 匿名；登录后按 uid 归属到人） ----------
CREATE TABLE IF NOT EXISTS meals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  uid         INTEGER NOT NULL DEFAULT 0,-- 0 = 访客（未登录）；登录后 = users.id
  sig         TEXT NOT NULL,             -- 餐盘组合签名，如 'greens,fish,rice|30|brisk|1'
  items       TEXT NOT NULL,             -- JSON 数组，食物 id 的有序列表（顺序即进食顺序，是核心变量）
  minutes     INTEGER NOT NULL,          -- 进餐时长
  activity    TEXT NOT NULL,             -- none / walk / brisk
  vinegar     INTEGER NOT NULL DEFAULT 0,-- 0/1 餐前喝醋
  peak        REAL NOT NULL,             -- 服务端重算的峰值，不信任前端传值
  g120        REAL NOT NULL,             -- 餐后 120 分钟值
  auc         REAL NOT NULL,
  created_at  TEXT NOT NULL              -- 只到「天」粒度，便于聚合又不构成行为画像
);
CREATE INDEX IF NOT EXISTS idx_meals_sig ON meals(sig);
CREATE INDEX IF NOT EXISTS idx_meals_uid ON meals(uid);

-- 聚合视图：同款吃法的分布（前台「同款吃法对照」直接查它）
CREATE VIEW IF NOT EXISTS meal_stats AS
SELECT sig,
       COUNT(*)              AS n,
       AVG(peak)             AS avg_peak,
       MIN(peak)             AS min_peak,
       MAX(peak)             AS max_peak
FROM meals
GROUP BY sig;

-- ---------- C · 学习足迹（匿名计数，无用户表） ----------
CREATE TABLE IF NOT EXISTS footprints (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,             -- 'hack' | 'food' | 'activity' | 'order'
  key         TEXT NOT NULL,             -- 如 'hack:3' / 'food:brownrice'
  hits        INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_footprints ON footprints(kind, key);

-- ---------- 状态条计数 ----------
CREATE TABLE IF NOT EXISTS stats (
  key         TEXT PRIMARY KEY,          -- 'visits' / 'curves' / 'foods_version'
  value       REAL NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL
);

-- ============================================================
-- D · 可选登录（服务端独有；浏览器端 IndexedDB 不建这两张表）
--   设计取舍：登录是为了「让记录跟着人走」，不是「验证身份」。
--   因此只存用户名与口令散列，不存邮箱 / 手机号 / 真实姓名 / 头像。
-- ============================================================

-- 用户：只存登录名与 scrypt 口令散列
--   role 预留：当前只用到 'user'；若将来要区分角色（如内容维护者），无需改表结构。
CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT NOT NULL UNIQUE,      -- 登录名（不必是真实姓名）
  pass_hash   TEXT NOT NULL,             -- scrypt：salt:hash（十六进制）
  role        TEXT NOT NULL DEFAULT 'user', -- 预留：user / admin
  created_at  TEXT NOT NULL              -- 只到「天」
);

-- 会话：登录后签发的随机令牌，可撤销、可过期
CREATE TABLE IF NOT EXISTS sessions (
  token       TEXT PRIMARY KEY,          -- 32 字节随机十六进制
  uid         INTEGER NOT NULL,          -- users.id
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL              -- 只到「天」
);
CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);

-- 知识库改动留痕：管理员改了哪条数据、从什么改成什么、什么时候（只到天）
-- 作品靠「数据来源可追溯」立身，所以能改就必须留痕，不许无声修改。
CREATE TABLE IF NOT EXISTS kb_changes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  uid         INTEGER NOT NULL,          -- users.id（谁改的）
  action      TEXT NOT NULL,             -- update / add / delete
  target      TEXT NOT NULL,             -- 如 foods:rice
  field       TEXT,                      -- 改了哪个字段
  before_val  TEXT,
  after_val   TEXT,
  created_at  TEXT NOT NULL
);
