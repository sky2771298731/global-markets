'use strict';
/*
 * 全球股市涨跌幅 — zero-dependency Node server for DeployVera.
 * Data: Stooq free daily CSV (https://stooq.com/q/d/l/?s=SYMBOL&i=d).
 * Change % is computed from the last two daily closes. No API key needed.
 * If Stooq is unreachable the API returns ok:false with the error —
 * it never fabricates numbers.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const CACHE_MS = 5 * 60 * 1000;      // successful payloads cached ~5 min
const FAIL_CACHE_MS = 60 * 1000;     // all-failed payloads retry sooner
const MIN_REFRESH_MS = 30 * 1000;    // manual refresh cannot bypass more often
const FETCH_TIMEOUT_MS = 9000;
const CONCURRENCY = 5;

// symbols: tried in order until one returns usable daily CSV.
// Stooq has no cash-index symbol for FTSE 100 / EURO STOXX 50 / ASX 200,
// so those fall back to the closest Stooq series (^UKLC UK large-cap,
// FX.C EURO STOXX 50 cash, ^AOR All Ordinaries). The API reports the
// symbol actually used in `symbolUsed` so nothing is mislabelled silently.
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

function stooqBase() {
  return (process.env.STOOQ_BASE || 'https://stooq.com').replace(/\/$/, '');
}

function yyyymmdd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

// Parse Stooq daily CSV: Date,Open,High,Low,Close,Volume
// Returns [{date, close}] ascending, valid rows only.
function parseDailyCsv(text) {
  if (!text || typeof text !== 'string') return [];
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0].toLowerCase().split(',').map((s) => s.trim());
  const dateIdx = header.indexOf('date');
  const closeIdx = header.indexOf('close');
  if (dateIdx === -1 || closeIdx === -1) return []; // e.g. "No data" / error page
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

// From parsed rows compute last price / change / change % / sparkline.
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

async function fetchSymbolCsv(symbol) {
  const now = new Date();
  const from = new Date(now.getTime() - 70 * 24 * 3600 * 1000);
  const to = new Date(now.getTime() + 24 * 3600 * 1000);
  let url = `${stooqBase()}/q/d/l/?s=${encodeURIComponent(symbol.toLowerCase())}` +
    `&d1=${yyyymmdd(from)}&d2=${yyyymmdd(to)}&i=d`;
  // Stooq gated CSV downloads behind a free apikey in 2026; optional env.
  if (process.env.STOOQ_APIKEY) url += `&apikey=${encodeURIComponent(process.env.STOOQ_APIKEY)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'global-markets/1.0 (+DeployVera)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// Yahoo Finance chart API (keyless fallback; Stooq CSV now needs a free
// apikey and its free history ends 2027-01-01). Returns rows like Stooq's.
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

async function fetchYahooQuote(symbol) {
  const base = (process.env.YAHOO_BASE || 'https://query1.finance.yahoo.com').replace(/\/$/, '');
  const url = `${base}/v8/finance/chart/${encodeURIComponent(symbol)}?range=3mo&interval=1d`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; global-markets/1.0)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return computeQuote(parseYahooChart(await res.json()));
  } finally {
    clearTimeout(timer);
  }
}

async function fetchIndex(index) {
  const errors = [];
  for (const symbol of index.symbols) {
    try {
      const quote = computeQuote(parseDailyCsv(await fetchSymbolCsv(symbol)));
      if (quote) {
        return {
          name: index.name, country: index.country, region: index.region,
          symbolUsed: symbol, sourceUsed: 'Stooq', ok: true, ...quote,
        };
      }
      errors.push(`Stooq ${symbol}: no usable data`);
    } catch (err) {
      errors.push(`Stooq ${symbol}: ${err.name === 'AbortError' ? 'timeout' : err.message}`);
    }
  }
  if (index.yahoo) {
    try {
      const quote = await fetchYahooQuote(index.yahoo);
      if (quote) {
        return {
          name: index.name, country: index.country, region: index.region,
          symbolUsed: index.yahoo, sourceUsed: 'Yahoo Finance', ok: true, ...quote,
        };
      }
      errors.push(`Yahoo ${index.yahoo}: no usable data`);
    } catch (err) {
      errors.push(`Yahoo ${index.yahoo}: ${err.name === 'AbortError' ? 'timeout' : err.message}`);
    }
  }
  return {
    name: index.name, country: index.country, region: index.region,
    symbolUsed: null, sourceUsed: null, ok: false, price: null, prevClose: null,
    change: null, changePct: null, date: null, spark: [],
    error: errors.join('; '),
  };
}

async function fetchAll() {
  const results = new Array(INDICES.length);
  let next = 0;
  async function worker() {
    while (next < INDICES.length) {
      const i = next++;
      results[i] = await fetchIndex(INDICES[i]);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const okCount = results.filter((r) => r.ok).length;
  return {
    ok: okCount > 0,
    source: 'Stooq / Yahoo Finance 日线收盘价（涨跌幅为最近两个交易日收盘对比，每项标注实际数据源）',
    updatedAt: new Date().toISOString(),
    count: results.length,
    okCount,
    error: okCount === 0
      ? '无法从 Stooq / Yahoo Finance 获取行情（网络或数据源异常），未显示任何编造数据。'
      : null,
    indices: results,
  };
}

let cache = null;       // { at: ms, payload }
let inflight = null;    // Promise, de-dupes concurrent refreshes

async function getMarkets(forceRefresh) {
  const now = Date.now();
  if (cache) {
    const ttl = cache.payload.ok ? CACHE_MS : FAIL_CACHE_MS;
    const fresh = now - cache.at < ttl;
    const refreshAllowed = now - cache.at >= MIN_REFRESH_MS;
    if (fresh && !(forceRefresh && refreshAllowed)) {
      return { ...cache.payload, cached: true };
    }
  }
  if (!inflight) {
    inflight = fetchAll()
      .then((payload) => {
        cache = { at: Date.now(), payload };
        return payload;
      })
      .finally(() => { inflight = null; });
  }
  const payload = await inflight;
  return { ...payload, cached: false };
}

const INDEX_HTML = () => fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        send(res, 200, 'text/html; charset=utf-8', INDEX_HTML());
      } else if (url.pathname === '/healthz') {
        send(res, 200, 'application/json; charset=utf-8',
          JSON.stringify({ ok: true, service: 'global-markets', time: new Date().toISOString() }));
      } else if (url.pathname === '/api/markets') {
        const payload = await getMarkets(url.searchParams.get('refresh') === '1');
        send(res, payload.ok ? 200 : 502, 'application/json; charset=utf-8',
          JSON.stringify(payload));
      } else {
        send(res, 404, 'application/json; charset=utf-8',
          JSON.stringify({ ok: false, error: 'not found' }));
      }
    } catch (err) {
      send(res, 500, 'application/json; charset=utf-8',
        JSON.stringify({ ok: false, error: String(err && err.message || err) }));
    }
  });
}

if (require.main === module) {
  createServer().listen(PORT, '0.0.0.0', () => {
    console.log(`global-markets listening on 0.0.0.0:${PORT}`);
  });
}

module.exports = { INDICES, parseDailyCsv, parseYahooChart, computeQuote, fetchIndex, createServer };
