'use strict';
/* Self-test with a local mock Stooq — no external network needed.
 * Mock numbers below are synthetic fixtures for logic testing only,
 * never served as real quotes. */
const assert = require('assert');
const http = require('http');

const { parseDailyCsv, parseYahooChart, computeQuote, createServer } = require('./server');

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

function get(port, pathName) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathName }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function testServerWithMockStooq() {
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/csv' });
    res.end(MOCK_CSV);
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.STOOQ_BASE = `http://127.0.0.1:${mock.address().port}`;

  const app = createServer();
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const port = app.address().port;
  try {
    const home = await get(port, '/');
    assert.strictEqual(home.status, 200);
    assert.ok(home.body.includes('全球股市涨跌幅'), 'homepage renders');

    const health = await get(port, '/healthz');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(JSON.parse(health.body).ok, true);

    const api = await get(port, '/api/markets');
    assert.strictEqual(api.status, 200);
    const data = JSON.parse(api.body);
    assert.strictEqual(data.ok, true);
    assert.strictEqual(data.count, 15);
    assert.strictEqual(data.okCount, 15, 'all indices resolved via mock');
    const spx = data.indices[0];
    assert.strictEqual(spx.name, '标普500');
    assert.strictEqual(spx.price, 101);
    assert.ok(Math.abs(spx.changePct - (-100 / 102)) < 1e-9);
    assert.ok(spx.symbolUsed, 'symbolUsed reported');
    assert.ok(data.updatedAt && data.source, 'meta fields present');
    console.log('ok - /, /healthz, /api/markets with mock Stooq');
  } finally {
    app.close();
    mock.close();
    delete process.env.STOOQ_BASE;
  }
}

(async () => {
  testParseAndCompute();
  await testServerWithMockStooq();
  console.log('all tests passed');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
