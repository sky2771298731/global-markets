# 全球股市涨跌幅 · Global Markets

零第三方依赖的 Node 网站：全球 15 个主要股指的近实时价、涨跌额、涨跌幅，
每 2 秒自动更新；点击任意一行展开实时 / 5日 / 30日 / 6个月K线（均线、成交量、十字线）。

## 运行

```bash
npm start          # 监听 0.0.0.0:$PORT（默认 3000），Node >= 18
npm test           # 本地 mock 自测（不需要外网）
```

DeployVera：把本目录文件作为项目，安装命令留空 / `npm ci` 均可（无依赖），
启动命令 `npm start`，端口用平台注入的 `$PORT`。

## 接口

- `GET /` — 单页前端（区域筛选、涨跌幅排序、2 秒轮询实时价、行展开K线；
  页面隐藏时暂停轮询，价格变动红/绿闪烁）
- `GET /api/quotes` — 15 个指数近实时价（一次批量请求），含最新价、涨跌额、
  涨跌幅（对昨收）、今高/今低、成交量、数据时间、市场状态
  （`trading` 交易中 / `closed` 已收盘 / `unknown` 未知）、今日分时迷你走势。
  服务端缓存约 3 秒，有人看页面时后台保持刷新。
- `GET /api/markets` — 日线收盘价与近 30 日迷你走势（兼容旧版），缓存约 10 分钟；
  `?refresh=1` 触发后台刷新（最短间隔 30 秒），立即返回现有缓存。
- `GET /api/chart?symbol=^GSPC&kind=realtime|5d|30d|6mo` — OHLCV K线数据，
  symbol 只允许下表 15 个指数；缓存实时约 30 秒、5日约 2 分钟、
  30日/6个月约 10 分钟。旧 kind `intraday`→`realtime`、`daily`→`6mo`
  仍兼容。四个 tab：实时=当日 1 分钟分时（展开时每 30 秒刷新）、
  5日=近 5 个交易日 5 分钟分时（每 60 秒刷新）、30日=近 30 个交易日
  日K、6个月=近 6 个月日K（约 120 根）；30日/6个月带 MA5/10/20
  （均线按完整 6 个月序列计算，30日截取显示不断头）与成交量。
- `GET /healthz` — 健康检查，200

## 健壮性（防 Failed to fetch）

所有行情接口都是 stale-while-revalidate：

- 有缓存立即返回（哪怕已过期），后台单飞异步刷新，用户请求几乎不等待上游；
- 服务启动即预热 quotes/markets 缓存；quotes 仅在最近 90 秒有人访问时
  后台每 3 秒刷新，没人看就不打上游（省免费容器配额、防 Yahoo 限流）；
- 冷缓存等待有上限（quotes/chart 8 秒、markets 10 秒），超时返回明确的
  错误 JSON，不挂死；
- 上游失败指数退避（quotes 5→60 秒封顶），且失败永不清空已有好数据；
- 前端 fetch 带超时、失败自动退避重试；已有数据时刷新失败保留旧数据并
  提示「数据可能延迟 · 更新于 HH:MM:SS」，不整表报错。
- 冷启动体验：免费容器闲置休眠后首次访问唤醒可能要 1–2 分钟（实测首页、
  /healthz、/api/markets 一度全部连接超时，约 1–2 分钟后恢复）。前端首次
  加载失败不直接报 Failed to fetch，而是显示「服务器唤醒中，正在重试…」
  并以递增间隔自动重试至少约 90 秒，成功后正常显示；超过总时长仍失败
  才显示错误和手动重试按钮。服务端启动预热保证唤醒后第一批请求尽快有缓存。

## 数据源与延迟说明

Yahoo Finance 免费接口（免 key）：

- 实时价：`query1.finance.yahoo.com/v7/finance/spark` 一次批量拉 15 个指数，
  失败自动切 `query2`。这是**近实时价，通常延迟数秒到十几秒**，
  不是交易所直连 tick；休市指数显示最后成交价和数据时间，不会假装跳动。
- 日线/K线：`query1.finance.yahoo.com/v8/finance/chart/{symbol}`，
  实时 `range=1d&interval=1m`、5日 `range=5d&interval=5m`、
  30日/6个月 `range=6mo&interval=1d`（前端截取显示根数）。
  指数成交量 Yahoo 常为 0，前端会如实标注
  「成交量数据不可用」。
- Stooq 日线 CSV 自 2026 年起需要免费 apikey（无 key 返回 403），
  仅当设置环境变量 `STOOQ_APIKEY` 时才作为日线 fallback 启用。

数据源失败时接口返回 `ok:false` 和错误信息，前端明确提示，绝不编造数字。

| 指数 | 地区 | Yahoo 符号 |
|---|---|---|
| 标普500 | 美国 | ^GSPC |
| 道琼斯工业 | 美国 | ^DJI |
| 纳斯达克100 | 美国 | ^NDX |
| 加拿大TSX | 加拿大 | ^GSPTSE |
| 巴西Bovespa | 巴西 | ^BVSP |
| 英国富时100 | 英国 | ^FTSE |
| 德国DAX | 德国 | ^GDAXI |
| 法国CAC40 | 法国 | ^FCHI |
| 欧洲斯托克50 | 欧元区 | ^STOXX50E |
| 日经225 | 日本 | ^N225 |
| 恒生指数 | 中国香港 | ^HSI |
| 上证综指 | 中国 | 000001.SS |
| 韩国KOSPI | 韩国 | ^KS11 |
| 印度Sensex | 印度 | ^BSESN |
| 澳洲ASX200 | 澳大利亚 | ^AXJO |

## 设计

模仿 cathrynlavery/diagram-design 的 editorial 设计系统：暖纸色背景 + 墨色文字、
单一强调色、1px hairline 边框、无阴影、圆角 ≤10px、4 的倍数间距；
标题 Instrument Serif、正文 Geist、数字 Geist Mono 等宽对齐。
K线纯 SVG 手绘（蜡烛 + MA5/MA10/MA20 + 成交量 + 十字线 tooltip），不引第三方库。
涨红跌绿（中国习惯），页脚已注明。
