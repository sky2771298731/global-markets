# 全球股市涨跌幅 · Global Markets

零第三方依赖的 Node 网站：全球 15 个主要股指的最新收盘价、涨跌额、涨跌幅与近 30 日迷你走势。

## 运行

```bash
npm start          # 监听 0.0.0.0:$PORT（默认 3000），Node >= 18
npm test           # 本地 mock 自测（不需要外网）
```

DeployVera：把本目录文件（或 global-markets.zip 解压后的根目录文件）作为项目，
安装命令留空 / `npm ci` 均可（无依赖），启动命令 `npm start`，端口用平台注入的 `$PORT`。

## 接口

- `GET /` — 单页前端（区域筛选、涨跌幅排序、60 秒自动刷新 + 手动刷新）
- `GET /api/markets` — JSON 行情，服务端缓存约 5 分钟；`?refresh=1` 强制刷新（最短间隔 30 秒）
- `GET /healthz` — 健康检查，200

## 数据源

双源，涨跌幅 = 最近两个交易日收盘价对比，API 每项以 `sourceUsed` 标注实际数据源：

1. Stooq 日线 CSV：`https://stooq.com/q/d/l/?s=SYMBOL&i=d`（取最近约 70 天）。
   注意：Stooq 自 2026 年 3–4 月起给 CSV 下载加了免费 apikey 门槛
   （无 key 返回 403），且其免费历史数据将于 2027-01-01 终止。
   如已申请到免费 key，设环境变量 `STOOQ_APIKEY` 即可启用 Stooq 源。
2. Yahoo Finance chart 接口（免 key fallback）：
   `https://query1.finance.yahoo.com/v8/finance/chart/SYMBOL?range=3mo&interval=1d`，
   符号为 ^GSPC、^DJI、^NDX、^GSPTSE、^BVSP、^FTSE、^GDAXI、^FCHI、^STOXX50E、
   ^N225、^HSI、000001.SS、^KS11、^BSESN、^AXJO（与上表顺序对应）。

两源都失败时接口返回 `ok:false` 和错误信息，前端明确提示，绝不编造数字。

符号（每个指数按顺序尝试，API 的 `symbolUsed` 标注实际命中的符号）：

| 指数 | 地区 | Stooq 符号 |
|---|---|---|
| 标普500 | 美国 | ^SPX → ^USLC |
| 道琼斯工业 | 美国 | ^DJI → ^USBC |
| 纳斯达克100 | 美国 | ^NDX → ^NDQ |
| 加拿大TSX | 加拿大 | ^TSX |
| 巴西Bovespa | 巴西 | ^BVP → ^BVSP |
| 英国富时100 | 英国 | ^FTSE → ^UKLC |
| 德国DAX | 德国 | ^DAX |
| 法国CAC40 | 法国 | ^CAC |
| 欧洲斯托克50 | 欧元区 | ^STOXX50E → FX.C |
| 日经225 | 日本 | ^NKX → ^N225 |
| 恒生指数 | 中国香港 | ^HSI |
| 上证综指 | 中国 | ^SHC |
| 韩国KOSPI | 韩国 | ^KOSPI |
| 印度Sensex | 印度 | ^SNX |
| 澳洲ASX200 | 澳大利亚 | ^AXJO → ^AOR |

注：Stooq 没有富时100 / 欧洲斯托克50 / ASX200 的现金指数符号，
fallback 分别是英国大盘股（^UKLC，点位与富时100一致）、
EURO STOXX 50 现金（FX.C）、澳洲综合指数 All Ordinaries（^AOR，与 ASX200 高度相关但不完全相同）。
部署后看 `/api/markets` 里每项的 `symbolUsed` 即可确认实际命中的是哪一个。

## 设计

模仿 cathrynlavery/diagram-design 的 editorial 设计系统：暖纸色背景 + 墨色文字、
单一强调色、1px hairline 边框、无阴影、圆角 ≤10px、4 的倍数间距；
标题 Instrument Serif、正文 Geist、数字 Geist Mono 等宽对齐。
涨红跌绿（中国习惯），页脚已注明。
