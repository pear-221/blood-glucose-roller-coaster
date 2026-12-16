# 你的血糖过山车

用参数化模型模拟进食顺序、主食替换对餐后血糖曲线的影响。前端是单文件 HTML，可离线运行；后端 Node.js + SQLite，零第三方依赖。

**在线体验入口：https://pear-221.github.io/blood-glucose-roller-coaster/**
（GitHub Pages 只托管静态前端，可离线体验实验与曲线；后端需按下方步骤本地启动）

**运行截图**

首页：

![首页](docs/home.png)

吃饭顺序实验的模拟结果（三条曲线与峰值）：

![实验结果](docs/lab-result.png)

## 功能

- 先选预测，再跑模拟，最后对照结果
- 进食顺序、主食替换、控糖窍门三个实验
- 74 种中式食物，GI 与碳水逐条标注来源
- 检测到后端时走在线模式，否则用浏览器本地库，界面会显示当前模式

## 运行

双击 `index.html` 即可使用全部功能，无需安装依赖。

后端需要 Node.js 22.5+（用到 `node:sqlite`）：

```bash
cd backend
node --no-warnings server.js     # http://127.0.0.1:8787/
```

接口清单在 `/api/openapi`，健康检查在 `/api/health`。启动时用 `seed/` 下的 JSON 灌库，该目录不能删。

## 实现

前端 `index.html` 单文件，原生 JS + Canvas 绘图，本地数据存 IndexedDB。后端只用 Node 内置模块：`http` + `node:sqlite`。

峰值由服务端重新计算，不接收前端传值。`backend/model.js` 是前端模型的移植，两端用 8.34 / 7.79 / 7.30 / 5.46 四个基准值校对一致性，`/api/health` 返回 `baseline_ok`。两端表结构同构：服务端 SQLite，浏览器 IndexedDB。

## 数据与边界

食物数据来源：WS/T 601—2018、《中国食物成分表》第 6 版、国际 GI 表，逐条见页面底部和 `backend/seed/sources.json`。

模型是教学用的情景比较模型。进餐顺序影响餐后血糖这一方向有文献支持（Shukla et al., *Diabetes Care*, 2015），曲线数值是为教学标定的参数，不是人体实测，不能用于诊断。模型不含年龄、性别、体重参数。
