/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS harness loads TypeScript in an isolated module context. */
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const root = path.resolve(__dirname, '..') + path.sep;
const req = createRequire(root + 'package.json');
const ts = req('typescript');
function load(file, overrides = {}) {
  const code = ts.transpileModule(fs.readFileSync(root + file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  vm.runInThisContext('(function(require,module,exports){' + code + '\n})', { filename: file })(
    name => name === 'server-only' ? {} : (overrides[name] ?? req(name)), mod, mod.exports);
  return mod.exports;
}
// Lightweight unit tests use explicit async doubles, not a SQL emulator.
// Actual schema, retention, aggregation and rollback run in tests/integration.
(async () => {
  const previousProxy = process.env.ANALYTICS_TRUST_PROXY;
  try {
    const stats = load('src/lib/visitor-analytics.ts');
    const headers = value => new Headers(value === null ? {} : { 'x-real-ip': value });
    delete process.env.ANALYTICS_TRUST_PROXY;
    assert.equal(stats.getVisitorIp(headers('192.0.2.1')), null);
    process.env.ANALYTICS_TRUST_PROXY = 'true';
    assert.equal(stats.getVisitorIp(headers('192.0.2.1')), '192.0.2.1');
    assert.equal(stats.getVisitorIp(headers('2001:0DB8:0:0:0:0:0:1')), '2001:db8::1');
    assert.equal(stats.getVisitorIp(headers('::ffff:192.0.2.1')), '192.0.2.1');
    for (const value of [null, 'bad', '192.0.2.1, 203.0.113.1', '192.0.2.1:80', 'fe80::1%eth0']) {
      assert.equal(stats.getVisitorIp(headers(value)), null);
    }
    assert.equal(stats.getVisitorIp(new Headers({'x-forwarded-for':'192.0.2.1'})), null);

    // Check PostgreSQL result conversion without starting a database.
    const results = [
      { rows: [] },
      { rows: [{ uniqueIps: 1, pageViews: '3' }] },
      { rows: [{ ip: '192.0.2.1', pageViews: '3', lastSeen: new Date('2026-12-01T00:00:00Z') }] },
    ];
    const visitorSummary = await stats.readVisitorStats({
      async query() {
        assert.ok(results.length, 'Unexpected statistics query');
        return results.shift();
      },
    });
    assert.equal(results.length, 0);
    assert.deepEqual(visitorSummary, {
      uniqueIps: 1, pageViews: 3, enabled: true,
      rows: [{ ip: '192.0.2.1', pageViews: 3, lastSeen: '2026-12-01T00:00:00Z' }],
    });

    const guard = load('src/lib/request-guard.ts', { './visitor-analytics': stats });
    let authenticated = false;
    let failWrite = false;
    let failRead = false;
    const trace = [];
    const poolResults = [];
    const client = {
      async query(sql, params) { trace.push({ sql, params }); return { rows: [] }; },
      release() { trace.push('release'); },
    };
    const pool = {
      async connect() { trace.push('connect'); return client; },
      async query() {
        trace.push('pool query');
        assert.ok(poolResults.length, 'Unexpected pool query');
        return poolResults.shift();
      },
    };
    const route = load('src/app/api/analytics/route.ts', {
      '../../../lib/postgres': {
        async initializeDatabase() { trace.push('initialize'); },
        postgres: () => pool,
      },
      '../../../lib/admin-auth': { isAdminAuthenticated: async () => authenticated },
      '../../../lib/request-guard': guard,
      '../../../lib/visitor-analytics': {
        ...stats,
        async pruneVisitorStats(connection) {
          assert.equal(connection, client);
          trace.push('prune');
          if (failWrite) throw new Error('Simulated write failure');
        },
        async recordVisitorPageView(connection, ip) {
          assert.equal(connection, client);
          trace.push({ ip });
        },
        async readVisitorStats(connection) {
          assert.equal(connection, client);
          if (failRead) throw new Error('Simulated read failure');
          return visitorSummary;
        },
      },
    });
    const denied = await route.GET();
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.ok(!(await denied.text()).includes('192.0.2'));
    assert.deepEqual(trace, []);

    const post = (eventType, ip) => route.POST(new Request('http://localhost/api/analytics', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(ip ? {'x-real-ip': ip} : {}) },
      body: JSON.stringify({eventType, toolName: 'test', ip: '198.51.100.99'}),
    }));
    assert.equal((await post('page_view', '192.0.2.1')).status, 200);
    assert.deepEqual(trace, [
      'initialize', 'connect', {sql: 'BEGIN', params: undefined},
      {sql: 'INSERT INTO analytics_events (event_type, tool_name) VALUES ($1, $2)', params: ['page_view', 'test']},
      'prune', {ip: '192.0.2.1'}, {sql: 'COMMIT', params: undefined}, 'release',
    ]);
    for (const [event, ip] of [['page_view', null], ['tool_use', '192.0.2.2']]) {
      trace.length = 0;
      assert.equal((await post(event, ip)).status, 200);
      assert.ok(!trace.some(item => item.ip), 'Only trusted page-view IPs may be recorded');
    }
    delete process.env.ANALYTICS_TRUST_PROXY;
    trace.length = 0;
    assert.equal((await post('page_view', '192.0.2.3')).status, 200);
    assert.ok(!trace.some(item => item.ip));

    trace.length = 0;
    const raw = body => route.POST(new Request('http://localhost/api/analytics', {method: 'POST', body}));
    assert.equal((await raw('x'.repeat(4097))).status, 413);
    assert.equal((await raw('{')).status, 400);
    assert.equal((await raw('null')).status, 400);
    assert.equal((await raw(JSON.stringify({eventType: 'tool_use', toolName: 'x'.repeat(129)}))).status, 400);
    assert.equal((await post('invalid', null)).status, 400);
    assert.deepEqual(trace, [], 'Invalid input must not reach the database');

    process.env.ANALYTICS_TRUST_PROXY = 'true';
    for (let i = 0; i < 60; i++) assert.equal((await post('page_view', '192.0.2.100')).status, 200);
    trace.length = 0;
    const limited = await post('page_view', '192.0.2.100');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.deepEqual(trace, [], 'Rate-limited input must not reach the database');

    failWrite = true;
    assert.equal((await post('page_view', '192.0.2.200')).status, 500);
    assert.deepEqual(trace.slice(-2), [{sql: 'ROLLBACK', params: undefined}, 'release']);
    assert.ok(!trace.some(item => item.sql === 'COMMIT'));
    failWrite = false;
    trace.length = 0;
    assert.equal((await post('page_view', '192.0.2.201')).status, 200);
    assert.deepEqual(trace.slice(-2), [{sql: 'COMMIT', params: undefined}, 'release']);

    authenticated = true;
    const queueReads = () => poolResults.push(
      {rows: [{pageViews: '2', toolUses: '1'}]},
      {rows: [{date: '2026-12-01', toolName: 'test', uses: '1'}]},
    );
    queueReads();
    const response = await route.GET();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      pageViews: 2, toolUses: 1, timeZone: 'Asia/Tokyo', visitorStats: visitorSummary,
      dailyToolUses: [{date: '2026-12-01', toolName: 'test', uses: 1}],
    });
    assert.equal(trace.at(-1), 'release');
    failRead = true;
    queueReads();
    const failed = await route.GET();
    assert.equal(failed.status, 500);
    assert.equal(failed.headers.get('cache-control'), 'no-store');
    assert.equal(trace.at(-1), 'release');
    assert.equal(poolResults.length, 0);
    // Guard against accidentally importing the heavy engine into this suite.
    assert.ok(!Object.keys(require.cache).some(file => /[\\/]@electric-sql[\\/]pglite[\\/]/.test(file)));
    console.log('PASS: analytics unit tests — IP validation, async result conversion, auth, request guards, transaction control and client release; no database engine loaded.');
  } finally {
    if (previousProxy === undefined) delete process.env.ANALYTICS_TRUST_PROXY;
    else process.env.ANALYTICS_TRUST_PROXY = previousProxy;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
