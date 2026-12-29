'use strict';
/*
 * 全球股市涨跌幅 — zero-dependency Node server for DeployVera.
 *
 * Data (Yahoo Finance, keyless):
 *   /api/quotes  spark batch endpoint, one request for all 15 indices,
 *                near-real-time price vs previous close. Server cache ~3s,
 *                background refresh while the page is being viewed.
 *   /api/markets daily closes (price/change/30d sparkline), cache ~10min.
 *   /api/chart   OHLCV for realtime (1d/1m) / 5d (5d/5m) / 30d / 6mo
 *                (daily candles) tabs, whitelisted symbols only, cache
 *                30s (realtime) / 2min (5d) / 10min (30d, 6mo).
 *
 * Robustness: every endpoint is stale-while-revalidate — a cached payload
 * is returned immediately (even when stale) while one background refresh
 * runs; a cold cache waits only up to a bounded limit and then returns a
 * clear error JSON instead of hanging. Upstream failures back off so a
 * sick Yahoo is never hammered. Numbers are never fabricated: failures
 * are reported as ok:false with the error.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const UA = 'Mozilla/5.0 (compatible; global-markets/1.2)';

const QUOTES_TTL_MS = 3000;          // spark cache; frontend polls every 2s
const QUOTES_WAIT_MS = 8000;         // cold-cache wait limit
const MARKETS_TTL_MS = 10 * 60 * 1000;
const MARKETS_WAIT_MS = 10000;
const MARKETS_MIN_REFRESH_MS = 30 * 1000;
const CHART_TTL_MS = { realtime: 30 * 1000, '5d': 2 * 60 * 1000, '30d': 10 * 60 * 1000, '6mo': 10 * 60 * 1000 };
const CHART_WAIT_MS = 8000;
const UPSTREAM_TIMEOUT_MS = 6000;    // per Yahoo request
const ACTIVE_WINDOW_MS = 90 * 1000;  // background quotes refresh only while viewed

// yahoo: symbol used for spark/chart. symbols: Stooq fallbacks, only tried
// when STOOQ_APIKEY is set (Stooq CSV is key-gated since 2026 and was the
// slow path: 15 indices x sequential 403s before reaching Yahoo).
const INDICES = [
  { name: '标普500',     country: '美国',     region: '美洲', symbols: ['^SPX', '^USLC'], yahoo: '^GSPC' },
  { name: '道琼斯工业',   country: '美国',     region: '美洲', symbols: ['^DJI', '^USBC'], yahoo: '^DJI' },
  { name: '纳斯达克100',  country: '美国',     region: '美洲', symbols: ['^NDX', '^NDQ'], yahoo: '^NDX' },
  { name: '加拿大TSX',    country: '加拿大',   region: '美洲', symbols: ['^TSX'], yahoo: '^GSPTSE' },
  { name: '巴西Bovespa',  country: '巴西',     region: '美洲', symbols: ['^BVP', '^BVSP'], yahoo: '^BVSP' },
  { name: '英国富时100',  country: '英国',     region: '欧洲', symbols: ['^FTSE', '^UKLC'], yahoo: '^FTSE' },
  { name: '德国DAX',      country: '德国',     region: '欧洲', symbols: ['^DAX'], yahoo: '^GDAXI' },
  { name: '法国CAC40',    country: '法国',     region: '欧洲', symbols: ['^CAC'], yahoo: '^FCHI' },
  { name: '欧洲斯托克50', country: '欧元区',   region: '欧洲', symbols: ['^STOXX50E', 'FX.C'], yahoo: '^STOXX50E' },
  { name: '日经225',      country: '日本',     region: '亚太', symbols: ['^NKX', '^N225'], yahoo: '^N225' },
  { name: '恒生指数',     country: '中国香港', region: '亚太', symbols: ['^HSI'], yahoo: '^HSI' },
  { name: '上证综指',     country: '中国',     region: '亚太', symbols: ['^SHC'], yahoo: '000001.SS' },
  { name: '韩国KOSPI',    country: '韩国',     region: '亚太', symbols: ['^KOSPI'], yahoo: '^KS11' },
  { name: '印度Sensex',   country: '印度',     region: '亚太', symbols: ['^SNX'], yahoo: '^BSESN' },
  { name: '澳洲ASX200',   country: '澳大利亚', region: '亚太', symbols: ['^AXJO', '^AOR'], yahoo: '^AXJO' },
];
const INDEX_BY_SYMBOL = new Map(INDICES.map((i) => [i.yahoo, i]));

/* ---------------- stale-while-revalidate cache ----------------
 * fetchFn() -> payload object (may be ok:false) or throws.
 * get(waitMs):
 *   - cached ok payload: return immediately; if stale, kick one
 *     background refresh (single-flight, failure backoff).
 *   - no cache, or cached failure past its short TTL: wait for the
 *     refresh up to waitMs, then return whatever we have (stale failure
 *     payload) or null on cold timeout/failure.
 * Returned payload is a shallow copy with cached/stale/ageMs attached.
 */
function makeSwrCache({ ttlMs, failTtlMs = 30000, backoffBaseMs = 5000, backoffMaxMs = 60000, fetchFn }) {
  let entry = null;        // { at, payload }
  let inflight = null;     // Promise<payload|null>, single-flight
  let failures = 0;
  let nextRetryAt = 0;

  function refresh() {
    if (inflight) return inflight;
    if (Date.now() < nextRetryAt) return Promise.resolve(entry ? entry.payload : null);
    inflight = (async () => {
      try {
        const payload = await fetchFn();
        if (payload && payload.ok) {
          entry = { at: Date.now(), payload };
          failures = 0;
          nextRetryAt = 0;
        } else if (payload) {
          // Upstream answered but with no usable data. Keep a good stale
          // payload if we have one; otherwise cache the failure briefly.
          if (!entry || !entry.payload.ok) entry = { at: Date.now(), payload };
          failures += 1;
          nextRetryAt = Date.now() + Math.min(backoffBaseMs * 2 ** (failures - 1), backoffMaxMs);
        }
        return entry ? entry.payload : payload;
      } catch (err) {
        failures += 1;
        nextRetryAt = Date.now() + Math.min(backoffBaseMs * 2 ** (failures - 1), backoffMaxMs);
        if (!entry) {
          entry = {
            at: Date.now(),
            payload: { ok: false, error: String((err && err.message) || err), updatedAt: new Date().toISOString() },
          };
        }
        return entry.payload;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  function decorate(payload, cached) {
    if (!payload) return null;
    const ageMs = entry ? Date.now() - entry.at : 0;
    const ttl = payload.ok ? ttlMs : failTtlMs;
    return { ...payload, cached, stale: ageMs >= ttl, ageMs };
  }

  async function get(waitMs) {
    const now = Date.now();
    if (entry && entry.payload.ok) {
      if (now - entry.at >= ttlMs) refresh(); // background, do not await
      return decorate(entry.payload, true);
    }
    const failFresh = entry && now - entry.at < failTtlMs;
    if (failFresh) return decorate(entry.payload, true);
    // Cold or stale-failure: bounded wait for a refresh.
    const pending = refresh();
    let timer;
    const waited = await Promise.race([
      pending,
      new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); }),
    ]);
    clearTimeout(timer);
    if (waited !== undefined) return decorate(waited, false);
    return entry ? decorate(entry.payload, true) : null; // timed out cold
  }

  return {
    get,
    refresh,
    peek: () => (entry ? decorate(entry.payload, true) : null),
    ageMs: () => (entry ? Date.now() - entry.at : Infinity),
  };
}

/* ---------------- upstream helpers ---------------- */

function yahooBases() {
  if (process.env.YAHOO_BASE) return [process.env.YAHOO_BASE.replace(/\/$/, '')];
  return ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
}

async function fetchJson(url, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('timeout');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Try query1, then query2. pathAndQuery starts with '/'.
async function yahooJson(pathAndQuery) {
  const errors = [];
  for (const base of yahooBases()) {
    try {
      return await fetchJson(base + pathAndQuery);
    } catch (err) {
      errors.push(`${base.replace('https://', '')}: ${err.message}`);
    }
  }
  throw new Error(errors.join('; '));
}

function num(v) {
  return Number.isFinite(v) ? v : null;
}

/* ---------------- /api/quotes (spark batch) ---------------- */

// 'trading' inside the regular session window Yahoo reports, 'closed'
// outside it, 'unknown' when Yahoo gives no session window. Never guessed
// from price movement.
function marketStateOf(meta, nowSec) {
  const regular = meta && meta.currentTradingPeriod && meta.currentTradingPeriod.regular;
  if (!regular || !Number.isFinite(regular.start) || !Number.isFinite(regular.end)) return 'unknown';
  return nowSec >= regular.start && nowSec <= regular.end ? 'trading' : 'closed';
}

function downsample(values, maxPoints) {
  const clean = values.filter((v) => Number.isFinite(v) && v > 0);
  if (clean.length <= maxPoints) return clean;
  const out = [];
  const step = (clean.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) out.push(clean[Math.round(i * step)]);
  return out;
}

// Parse spark payload into Map<symbol, quote-fields>. Order in the
// response is not guaranteed, so key by symbol.
function parseSpark(json, nowSec = Math.floor(Date.now() / 1000)) {
  const out = new Map();
  const results = json && json.spark && Array.isArray(json.spark.result) ? json.spark.result : [];
  for (const item of results) {
    const resp = item && Array.isArray(item.response) ? item.response[0] : null;
    const meta = resp && resp.meta;
    const symbol = (item && item.symbol) || (meta && meta.symbol);
    if (!symbol || !meta) continue;
    const price = num(meta.regularMarketPrice);
    if (price === null || price <= 0) continue;
    const prevClose = num(meta.previousClose) ?? num(meta.chartPreviousClose);
    const change = prevClose !== null ? price - prevClose : null;
    const changePct = prevClose
      ? (change / prevClose) * 100
      : num(meta.regularMarketChangePercent);
    const closes = resp.indicators && resp.indicators.quote &&
      resp.indicators.quote[0] && resp.indicators.quote[0].close;
    out.set(symbol, {
      symbol,
      price,
      prevClose,
      change,
      changePct,
      dayHigh: num(meta.regularMarketDayHigh),
      dayLow: num(meta.regularMarketDayLow),
      volume: num(meta.regularMarketVolume),
      currency: meta.currency || null,
      marketTime: Number.isFinite(meta.regularMarketTime)
        ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
      marketState: marketStateOf(meta, nowSec),
      spark: Array.isArray(closes) ? downsample(closes, 60) : [],
    });
  }
  return out;
}

async function fetchQuotes() {
  const symbols = INDICES.map((i) => encodeURIComponent(i.yahoo)).join(',');
  const json = await yahooJson(`/v7/finance/spark?symbols=${symbols}&range=1d&interval=1m`);
  const bySymbol = parseSpark(json);
  const quotes = INDICES.map((index) => {
    const q = bySymbol.get(index.yahoo);
    if (!q) {
      return {
        name: index.name, country: index.country, region: index.region,
        symbol: index.yahoo, ok: false, price: null, prevClose: null,
        change: null, changePct: null, dayHigh: null, dayLow: null,
        volume: null, currency: null, marketTime: null,
        marketState: 'unknown', spark: [], error: 'Yahoo spark 未返回该指数',
      };
    }
    return { name: index.name, country: index.country, region: index.region, ok: true, error: null, ...q };
  });
  const okCount = quotes.filter((q) => q.ok).length;
  return {
    ok: okCount > 0,
    source: 'Yahoo Finance 近实时价（免费源，通常延迟数秒到十几秒，非交易所直连）',
    updatedAt: new Date().toISOString(),
    count: quotes.length,
    okCount,
    error: okCount === 0 ? '无法从 Yahoo Finance 获取实时行情，未显示任何编造数据。' : null,
    quotes,
  };
}

/* ---------------- /api/markets (daily closes, compat) ---------------- */

function stooqBase() {
  return (process.env.STOOQ_BASE || 'https://stooq.com').replace(/\/$/, '');
}

function yyyymmdd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

// Parse Stooq daily CSV: Date,Open,High,Low,Close,Volume
function parseDailyCsv(text) {
  if (!text || typeof text !== 'string') return [];
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0].toLowerCase().split(',').map((s) => s.trim());
  const dateIdx = header.indexOf('date');
  const closeIdx = header.indexOf('close');
  if (dateIdx === -1 || closeIdx === -1) return [];
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    const date = (cols[dateIdx] || '').trim();
    const close = Number(cols[closeIdx]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(close) && close > 0) {
      rows.push({ date, close });
    }
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return rows;
}

// From parsed daily rows compute last price / change / change % / sparkline.
function computeQuote(rows) {
  if (!rows || rows.length < 2) return null;
  const last = rows[rows.length - 1];
  const prev = rows[rows.length - 2];
  const change = last.close - prev.close;
  return {
    price: last.close,
    prevClose: prev.close,
    change,
    changePct: (change / prev.close) * 100,
    date: last.date,
    spark: rows.slice(-30).map((r) => r.close),
  };
}

// Yahoo chart daily closes -> [{date, close}] (exchange-local date).
function parseYahooChart(json) {
  const result = json && json.chart && json.chart.result && json.chart.result[0];
  if (!result || !Array.isArray(result.timestamp)) return [];
  const closes = result.indicators && result.indicators.quote &&
    result.indicators.quote[0] && result.indicators.quote[0].close;
  if (!Array.isArray(closes)) return [];
  const offset = (result.meta && result.meta.gmtoffset) || 0;
  const rows = [];
  for (let i = 0; i < result.timestamp.length; i++) {
    const close = closes[i];
    if (Number.isFinite(close) && close > 0) {
      const d = new Date((result.timestamp[i] + offset) * 1000);
      rows.push({ date: d.toISOString().slice(0, 10), close });
    }
  }
  return rows;
}

async function fetchStooqQuote(index) {
  const now = new Date();
  const from = new Date(now.getTime() - 70 * 24 * 3600 * 1000);
  const to = new Date(now.getTime() + 24 * 3600 * 1000);
  for (const symbol of index.symbols) {
    const url = `${stooqBase()}/q/d/l/?s=${encodeURIComponent(symbol.toLowerCase())}` +
      `&d1=${yyyymmdd(from)}&d2=${yyyymmdd(to)}&i=d` +
      `&apikey=${encodeURIComponent(process.env.STOOQ_APIKEY)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
      if (!res.ok) continue;
      const quote = computeQuote(parseDailyCsv(await res.text()));
      if (quote) return { symbolUsed: symbol, sourceUsed: 'Stooq', ...quote };
    } catch (_) {
      // try next symbol
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function fetchIndex(index) {
  const errors = [];
  try {
    const json = await yahooJson(
      `/v8/finance/chart/${encodeURIComponent(index.yahoo)}?range=3mo&interval=1d`);
    const quote = computeQuote(parseYahooChart(json));
    if (quote) {
      return {
        name: index.name, country: index.country, region: index.region,
        symbol: index.yahoo, symbolUsed: index.yahoo,
        sourceUsed: 'Yahoo Finance', ok: true, error: null, ...quote,
      };
    }
    errors.push(`Yahoo ${index.yahoo}: no usable data`);
  } catch (err) {
    errors.push(`Yahoo ${index.yahoo}: ${err.message}`);
  }
  if (process.env.STOOQ_APIKEY) {
    const quote = await fetchStooqQuote(index);
    if (quote) {
      return {
        name: index.name, country: index.country, region: index.region,
        symbol: index.yahoo, ok: true, error: null, ...quote,
      };
    }
    errors.push('Stooq: no usable data');
  }
  return {
    name: index.name, country: index.country, region: index.region,
    symbol: index.yahoo, symbolUsed: null, sourceUsed: null, ok: false,
    price: null, prevClose: null, change: null, changePct: null,
    date: null, spark: [], error: errors.join('; '),
  };
}

async function fetchMarkets() {
  const results = new Array(INDICES.length);
  let next = 0;
  async function worker() {
    while (next < INDICES.length) {
      const i = next++;
      results[i] = await fetchIndex(INDICES[i]);
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  const okCount = results.filter((r) => r.ok).length;
  return {
    ok: okCount > 0,
    source: 'Yahoo Finance 日线收盘价（涨跌幅为最近两个交易日收盘对比）',
    updatedAt: new Date().toISOString(),
    count: results.length,
    okCount,
    error: okCount === 0
      ? '无法从 Yahoo Finance 获取日线行情，未显示任何编造数据。'
      : null,
    indices: results,
  };
}

/* ---------------- /api/chart (OHLCV candles) ---------------- */

// Tab kinds. 30d and 6mo share the 6mo daily upstream series; the
// frontend slices the last 30 candles for 30d so MA5/10/20 computed on
// the full series stay continuous at the left edge.
const CHART_KINDS = {
  realtime: { range: '1d', interval: '1m' },
  '5d': { range: '5d', interval: '5m' },
  '30d': { range: '6mo', interval: '1d' },
  '6mo': { range: '6mo', interval: '1d' },
};
// v1.1 kind names still accepted (weekly had no equivalent and is gone).
const CHART_KIND_ALIASES = { intraday: 'realtime', daily: '6mo' };

// Yahoo chart payload -> { meta, points:[{t,open,high,low,close,volume}] }
function parseChartOhlcv(json) {
  const result = json && json.chart && json.chart.result && json.chart.result[0];
  if (!result || !Array.isArray(result.timestamp)) return { meta: null, points: [] };
  const q = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
  const points = [];
  for (let i = 0; i < result.timestamp.length; i++) {
    const close = num(q.close && q.close[i]);
    if (close === null || close <= 0) continue;
    points.push({
      t: result.timestamp[i],
      open: num(q.open && q.open[i]) ?? close,
      high: num(q.high && q.high[i]) ?? close,
      low: num(q.low && q.low[i]) ?? close,
      close,
      volume: num(q.volume && q.volume[i]),
    });
  }
  const m = result.meta || {};
  return {
    meta: {
      symbol: m.symbol || null,
      currency: m.currency || null,
      gmtoffset: num(m.gmtoffset) ?? 0,
      timezone: m.exchangeTimezoneName || m.timezone || null,
      price: num(m.regularMarketPrice),
      prevClose: num(m.previousClose) ?? num(m.chartPreviousClose),
      dayHigh: num(m.regularMarketDayHigh),
      dayLow: num(m.regularMarketDayLow),
      volume: num(m.regularMarketVolume),
      marketTime: Number.isFinite(m.regularMarketTime)
        ? new Date(m.regularMarketTime * 1000).toISOString() : null,
      marketState: marketStateOf(m, Math.floor(Date.now() / 1000)),
    },
    points,
  };
}

async function fetchChart(index, kind) {
  const { range, interval } = CHART_KINDS[kind];
  const json = await yahooJson(
    `/v8/finance/chart/${encodeURIComponent(index.yahoo)}?range=${range}&interval=${interval}`);
  const { meta, points } = parseChartOhlcv(json);
  if (!points.length) throw new Error(`Yahoo ${index.yahoo} ${kind}: no usable data`);
  return {
    ok: true,
    symbol: index.yahoo,
    name: index.name,
    kind,
    source: 'Yahoo Finance',
    updatedAt: new Date().toISOString(),
    meta,
    points,
    error: null,
  };
}

/* ---------------- caches + background refresh ---------------- */

const quotesCache = makeSwrCache({
  ttlMs: QUOTES_TTL_MS, failTtlMs: 15000,
  backoffBaseMs: 5000, backoffMaxMs: 60000, fetchFn: fetchQuotes,
});
const marketsCache = makeSwrCache({
  ttlMs: MARKETS_TTL_MS, failTtlMs: 60000,
  backoffBaseMs: 30000, backoffMaxMs: 300000, fetchFn: fetchMarkets,
});
const chartCaches = new Map(); // `${symbol}|${kind}` -> cache (<=60 entries)
function chartCacheFor(index, kind) {
  const key = `${index.yahoo}|${kind}`;
  if (!chartCaches.has(key)) {
    chartCaches.set(key, makeSwrCache({
      ttlMs: CHART_TTL_MS[kind], failTtlMs: 30000,
      backoffBaseMs: 10000, backoffMaxMs: 120000,
      fetchFn: () => fetchChart(index, kind),
    }));
  }
  return chartCaches.get(key);
}

let lastQuotesAccessAt = 0;

// Prewarm + keep-warm. Only started by the real server (not tests).
function startBackground() {
  quotesCache.refresh();
  marketsCache.refresh();
  const quotesTimer = setInterval(() => {
    // Only burn upstream requests while someone is actually viewing.
    if (Date.now() - lastQuotesAccessAt < ACTIVE_WINDOW_MS &&
        quotesCache.ageMs() >= QUOTES_TTL_MS) {
      quotesCache.refresh();
    }
  }, 1000);
  const marketsTimer = setInterval(() => {
    if (marketsCache.ageMs() >= MARKETS_TTL_MS) marketsCache.refresh();
  }, 60 * 1000);
  quotesTimer.unref();
  marketsTimer.unref();
  return { quotesTimer, marketsTimer };
}

/* ---------------- HTTP ---------------- */

const INDEX_HTML = () => fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendJson(res, status, payload) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(payload));
}

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        send(res, 200, 'text/html; charset=utf-8', INDEX_HTML());
      } else if (url.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, service: 'global-markets', time: new Date().toISOString() });
      } else if (url.pathname === '/api/quotes') {
        lastQuotesAccessAt = Date.now();
        const payload = await quotesCache.get(QUOTES_WAIT_MS);
        if (!payload) {
          sendJson(res, 502, {
            ok: false, quotes: [], count: INDICES.length, okCount: 0,
            updatedAt: new Date().toISOString(),
            error: '行情源响应超时，请稍后重试（服务器正在后台重试）。',
          });
        } else {
          sendJson(res, payload.ok ? 200 : 502, payload);
        }
      } else if (url.pathname === '/api/markets') {
        if (url.searchParams.get('refresh') === '1' &&
            marketsCache.ageMs() >= MARKETS_MIN_REFRESH_MS) {
          marketsCache.refresh(); // background; stale payload returned now
        }
        const payload = await marketsCache.get(MARKETS_WAIT_MS);
        if (!payload) {
          sendJson(res, 502, {
            ok: false, indices: [], count: INDICES.length, okCount: 0,
            updatedAt: new Date().toISOString(),
            error: '日线行情源响应超时，请稍后重试（服务器正在后台重试）。',
          });
        } else {
          sendJson(res, payload.ok ? 200 : 502, payload);
        }
      } else if (url.pathname === '/api/chart') {
        const symbol = url.searchParams.get('symbol') || '';
        const rawKind = url.searchParams.get('kind') || '';
        const kind = CHART_KIND_ALIASES[rawKind] || rawKind;
        const index = INDEX_BY_SYMBOL.get(symbol);
        if (!index) {
          sendJson(res, 400, { ok: false, error: 'symbol 不在支持的指数列表内' });
        } else if (!CHART_KINDS[kind]) {
          sendJson(res, 400, { ok: false, error: 'kind 必须是 realtime / 5d / 30d / 6mo' });
        } else {
          const payload = await chartCacheFor(index, kind).get(CHART_WAIT_MS);
          if (!payload) {
            sendJson(res, 502, {
              ok: false, symbol, kind, points: [],
              error: 'K线数据源响应超时，请稍后重试。',
            });
          } else {
            sendJson(res, payload.ok ? 200 : 502, payload);
          }
        }
      } else {
        sendJson(res, 404, { ok: false, error: 'not found' });
      }
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    }
  });
}

if (require.main === module) {
  createServer().listen(PORT, '0.0.0.0', () => {
    console.log(`global-markets listening on 0.0.0.0:${PORT}`);
    startBackground();
  });
}

module.exports = {
  INDICES, parseDailyCsv, parseYahooChart, computeQuote, fetchIndex,
  parseSpark, parseChartOhlcv, marketStateOf, makeSwrCache, createServer,
};
