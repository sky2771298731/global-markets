'use strict';
/* Self-test with a local mock Yahoo — no external network needed.
 * Mock numbers below are synthetic fixtures for logic testing only,
 * never served as real quotes. */
const assert = require('assert');
const http = require('http');

const {
  parseDailyCsv, parseYahooChart, computeQuote,
  parseSpark, parseChartOhlcv, makeSwrCache, createServer,
} = require('./server');

const MOCK_CSV = [
  'Date,Open,High,Low,Close,Volume',
  '2026-12-21,99,101,98,100,0',
  '2026-12-22,100,103,99,102,0',
  '2026-12-23,bad,row,here,NaN,0',
  '2026-12-24,102,102,100,101,0',
].join('\n');

function testParseAndCompute() {
  const rows = parseDailyCsv(MOCK_CSV);
  assert.strictEqual(rows.length, 3, 'invalid row filtered');
  const q = computeQuote(rows);
  assert.strictEqual(q.price, 101);
  assert.strictEqual(q.prevClose, 102);
  assert.strictEqual(q.change, -1);
  assert.ok(Math.abs(q.changePct - (-100 / 102)) < 1e-9, 'changePct math');
  assert.strictEqual(q.date, '2026-12-24');
  assert.deepStrictEqual(q.spark, [100, 102, 101]);

  assert.deepStrictEqual(parseDailyCsv('No data'), [], 'error text -> no rows');
  assert.deepStrictEqual(parseDailyCsv(''), []);
  assert.strictEqual(computeQuote([{ date: '2026-01-01', close: 1 }]), null, 'need 2 rows');
  const yRows = parseYahooChart({ chart: { result: [{
    meta: { gmtoffset: 28800 },
    timestamp: [1766275200, 1766361600, 1766448000],
    indicators: { quote: [{ close: [100, null, 103] }] },
  }] } });
  assert.strictEqual(yRows.length, 2, 'yahoo null closes filtered');
  assert.strictEqual(computeQuote(yRows).changePct, 3, 'yahoo changePct');
  assert.deepStrictEqual(parseYahooChart({ chart: { result: null } }), []);
  console.log('ok - parseDailyCsv / parseYahooChart / computeQuote');
}

function sparkFixture() {
  const now = 1800000000;
  return {
    now,
    json: { spark: { result: [
      // deliberately out of order vs request, one trading one closed
      { symbol: '^HSI', response: [{
        meta: {
          symbol: '^HSI', currency: 'HKD', regularMarketPrice: 110,
          previousClose: 100, regularMarketChangePercent: 10,
          regularMarketDayHigh: 112, regularMarketDayLow: 99,
          regularMarketVolume: 12345, regularMarketTime: now - 30,
          gmtoffset: 28800,
          currentTradingPeriod: { regular: { start: now - 3600, end: now + 3600 } },
        },
        timestamp: [now - 120, now - 60, now],
        indicators: { quote: [{ close: [105, null, 110] }] },
      }] },
      { symbol: '^GSPC', response: [{
        meta: {
          symbol: '^GSPC', currency: 'USD', regularMarketPrice: 90,
          chartPreviousClose: 100, regularMarketTime: now - 7200,
          gmtoffset: -18000,
          currentTradingPeriod: { regular: { start: now - 20000, end: now - 10000 } },
        },
        timestamp: [now - 7200],
        indicators: { quote: [{ close: [90] }] },
      }] },
      { symbol: '^BROKEN', response: [{ meta: { symbol: '^BROKEN' } }] },
    ] } },
  };
}

function testParseSpark() {
  const { now, json } = sparkFixture();
  const bySymbol = parseSpark(json, now);
  assert.strictEqual(bySymbol.size, 2, 'broken entry skipped');
  const hsi = bySymbol.get('^HSI');
  assert.strictEqual(hsi.price, 110);
  assert.strictEqual(hsi.change, 10);
  assert.strictEqual(hsi.changePct, 10);
  assert.strictEqual(hsi.marketState, 'trading');
  assert.deepStrictEqual(hsi.spark, [105, 110], 'null closes dropped from spark');
  const gspc = bySymbol.get('^GSPC');
  assert.strictEqual(gspc.prevClose, 100, 'chartPreviousClose fallback');
  assert.strictEqual(gspc.changePct, -10);
  assert.strictEqual(gspc.marketState, 'closed');
  assert.deepStrictEqual(parseSpark(null, now).size, 0);
  assert.deepStrictEqual(parseSpark({ spark: { result: [] } }, now).size, 0);
  console.log('ok - parseSpark (order, trading/closed, fallbacks)');
}

function testParseChartOhlcv() {
  const { meta, points } = parseChartOhlcv({ chart: { result: [{
    meta: {
      symbol: '^GSPC', currency: 'USD', gmtoffset: -18000,
      exchangeTimezoneName: 'America/New_York', regularMarketPrice: 103,
      previousClose: 100, regularMarketDayHigh: 104, regularMarketDayLow: 99,
      regularMarketVolume: 999, regularMarketTime: 1800000000,
    },
    timestamp: [1000, 2000, 3000],
    indicators: { quote: [{
      open: [100, null, 102], high: [101, 103, null],
      low: [99, 100, 101], close: [100.5, null, 103], volume: [10, 20, null],
    }] },
  }] } });
  assert.strictEqual(points.length, 2, 'null-close point dropped');
  assert.deepStrictEqual(points[0],
    { t: 1000, open: 100, high: 101, low: 99, close: 100.5, volume: 10 });
  assert.strictEqual(points[1].high, 103, 'null high falls back to close');
  assert.strictEqual(points[1].volume, null);
  assert.strictEqual(meta.prevClose, 100);
  assert.strictEqual(meta.timezone, 'America/New_York');
  assert.deepStrictEqual(parseChartOhlcv({ chart: { result: null } }).points, []);
  console.log('ok - parseChartOhlcv');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function testSwrCache() {
  let calls = 0;
  let failNext = false;
  const cache = makeSwrCache({
    ttlMs: 60, failTtlMs: 40, backoffBaseMs: 30, backoffMaxMs: 60,
    fetchFn: async () => {
      calls += 1;
      await sleep(20);
      if (failNext) throw new Error('upstream down');
      return { ok: true, n: calls, updatedAt: new Date().toISOString() };
    },
  });

  const first = await cache.get(1000);           // cold: waits
  assert.strictEqual(first.n, 1);
  assert.strictEqual(first.cached, false);
  const fresh = await cache.get(1000);           // fresh hit, no refetch
  assert.strictEqual(fresh.cached, true);
  assert.strictEqual(fresh.stale, false);
  assert.strictEqual(calls, 1);

  await sleep(80);                                // past TTL
  const stale = await cache.get(1000);            // stale returned at once
  assert.strictEqual(stale.n, 1, 'stale payload served while refreshing');
  assert.strictEqual(stale.stale, true);
  await sleep(50);                                // background refresh lands
  const refreshed = await cache.get(1000);
  assert.strictEqual(refreshed.n, 2, 'background refresh updated cache');

  failNext = true;
  await sleep(80);
  const staleOnFail = await cache.get(1000);      // refresh will fail
  assert.strictEqual(staleOnFail.n, 2);
  await sleep(50);
  const stillStale = await cache.get(1000);       // failure keeps stale data
  assert.strictEqual(stillStale.ok, true);
  assert.strictEqual(stillStale.n, 2, 'upstream failure never clears good data');

  // Cold cache + slow upstream -> bounded wait returns null, not a hang.
  const slow = makeSwrCache({
    ttlMs: 1000, failTtlMs: 100,
    fetchFn: async () => { await sleep(300); return { ok: true, n: 1 }; },
  });
  const t0 = Date.now();
  const timedOut = await slow.get(50);
  assert.strictEqual(timedOut, null, 'cold timeout returns null');
  assert.ok(Date.now() - t0 < 250, 'wait was bounded');
  await sleep(350);                               // refresh still landed
  const after = await slow.get(50);
  assert.strictEqual(after.n, 1, 'late refresh populates cache');
  console.log('ok - SWR cache (stale serve, failure keep, cold timeout)');
}

function get(port, pathName) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathName }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function mockYahoo() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/v7/finance/spark') {
      const symbols = url.searchParams.get('symbols').split(',');
      const now = Math.floor(Date.now() / 1000);
      res.end(JSON.stringify({ spark: { result: symbols.map((symbol) => ({
        symbol,
        response: [{
          meta: {
            symbol, currency: 'USD', regularMarketPrice: 110,
            previousClose: 100, regularMarketDayHigh: 112,
            regularMarketDayLow: 99, regularMarketVolume: 1000,
            regularMarketTime: now, gmtoffset: 0,
            currentTradingPeriod: { regular: { start: now - 3600, end: now + 3600 } },
          },
          timestamp: [now - 60, now],
          indicators: { quote: [{ close: [105, 110] }] },
        }],
      })) } }));
    } else if (url.pathname.startsWith('/v8/finance/chart/')) {
      const symbol = decodeURIComponent(url.pathname.split('/').pop());
      const base = 1766275200;
      res.end(JSON.stringify({ chart: { result: [{
        meta: {
          symbol, currency: 'USD', gmtoffset: 0, regularMarketPrice: 101,
          previousClose: 100, regularMarketTime: base + 3 * 86400,
        },
        timestamp: [base, base + 86400, base + 2 * 86400, base + 3 * 86400],
        indicators: { quote: [{
          open: [99, 100, 102, 101], high: [101, 103, 103, 102],
          low: [98, 99, 100, 100], close: [100, 102, 101, 101],
          volume: [10, 20, 30, 40],
        }] },
      }] } }));
    } else {
      res.writeHead(404); res.end('{}');
    }
  });
}

async function testServerWithMockYahoo() {
  const mock = mockYahoo();
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.YAHOO_BASE = `http://127.0.0.1:${mock.address().port}`;

  const app = createServer();
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const port = app.address().port;
  try {
    const home = await get(port, '/');
    assert.strictEqual(home.status, 200);
    assert.ok(home.body.includes('全球股市涨跌幅'), 'homepage renders');
    assert.ok(home.body.includes('/api/quotes'), 'homepage polls quotes');
    for (const label of ['实时', '5日', '30日', '6个月']) {
      assert.ok(home.body.includes(label), 'homepage has tab ' + label);
    }

    const health = await get(port, '/healthz');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(JSON.parse(health.body).ok, true);

    const quotes = await get(port, '/api/quotes');
    assert.strictEqual(quotes.status, 200);
    const q = JSON.parse(quotes.body);
    assert.strictEqual(q.ok, true);
    assert.strictEqual(q.count, 15);
    assert.strictEqual(q.okCount, 15, 'all indices via spark batch');
    assert.strictEqual(q.quotes[0].name, '标普500');
    assert.strictEqual(q.quotes[0].price, 110);
    assert.strictEqual(q.quotes[0].changePct, 10);
    assert.strictEqual(q.quotes[0].marketState, 'trading');
    assert.ok(q.quotes[0].marketTime, 'marketTime present');

    const markets = await get(port, '/api/markets');
    assert.strictEqual(markets.status, 200);
    const m = JSON.parse(markets.body);
    assert.strictEqual(m.ok, true);
    assert.strictEqual(m.okCount, 15);
    assert.strictEqual(m.indices[0].price, 101);
    assert.strictEqual(m.indices[0].symbol, '^GSPC');
    assert.ok(m.indices[0].spark.length >= 2, '30d spark present');

    for (const kind of ['realtime', '5d', '30d', '6mo']) {
      const chart = await get(port,
        '/api/chart?symbol=' + encodeURIComponent('^GSPC') + '&kind=' + kind);
      assert.strictEqual(chart.status, 200, kind + ' chart ok');
      const c = JSON.parse(chart.body);
      assert.strictEqual(c.ok, true);
      assert.strictEqual(c.kind, kind);
      assert.strictEqual(c.points.length, 4);
      assert.strictEqual(c.points[0].close, 100);
      assert.strictEqual(c.meta.prevClose, 100);
    }
    const legacy = await get(port,
      '/api/chart?symbol=' + encodeURIComponent('^GSPC') + '&kind=intraday');
    assert.strictEqual(legacy.status, 200, 'legacy intraday alias ok');
    assert.strictEqual(JSON.parse(legacy.body).kind, 'realtime', 'intraday maps to realtime');
    const badSymbol = await get(port, '/api/chart?symbol=AAPL&kind=6mo');
    assert.strictEqual(badSymbol.status, 400, 'non-whitelisted symbol rejected');
    const badKind = await get(port,
      '/api/chart?symbol=' + encodeURIComponent('^GSPC') + '&kind=yearly');
    assert.strictEqual(badKind.status, 400, 'bad kind rejected');

    console.log('ok - /, /healthz, /api/quotes, /api/markets, /api/chart with mock Yahoo');
  } finally {
    app.close();
    mock.close();
    delete process.env.YAHOO_BASE;
  }
}

(async () => {
  testParseAndCompute();
  testParseSpark();
  testParseChartOhlcv();
  await testSwrCache();
  await testServerWithMockYahoo();
  console.log('all tests passed');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
