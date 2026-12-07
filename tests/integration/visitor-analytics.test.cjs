/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS harness loads TypeScript in an isolated module context. */
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const root = path.resolve(__dirname, '../..') + path.sep;
const req = createRequire(root + 'package.json');
const ts = req('typescript');
const { PGlite } = req('@electric-sql/pglite');
function load(file, overrides = {}) {
  const code = ts.transpileModule(fs.readFileSync(root + file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  vm.runInThisContext('(function(require,module,exports){' + code + '\n})', { filename: file })(
    name => name === 'server-only' ? {} : (overrides[name] ?? req(name)), mod, mod.exports);
  return mod.exports;
}
(async () => {
  const previousProxy = process.env.ANALYTICS_TRUST_PROXY;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  // Never load the real pg Pool or use a production DSN. Run production SQL
  // against an in-memory PostgreSQL engine; this adapter covers serial calls,
  // not network/pool behavior or concurrency between database connections.
  const db = new PGlite();
  const client = {
    async query(sql, params) {
      return params === undefined ? (await db.exec(sql)).at(-1) : db.query(sql, params);
    },
    release() {},
  };
  const pool = { query: client.query, connect: async () => client };
  process.env.DATABASE_URL = 'postgres://unused.invalid/in_memory_test';
  try {
    const database = load('src/lib/postgres.ts', { pg: { Pool: function () { return pool; } } });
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
    await database.initializeDatabase();
    await database.initializeDatabase();
    await stats.recordVisitorPageView(client, '192.0.2.1');
    await stats.recordVisitorPageView(client, '192.0.2.1');
    await stats.recordVisitorPageView(client, '2001:db8::1');
    await client.query("INSERT INTO visitor_ip_daily(day,ip,page_views) VALUES((now() AT TIME ZONE 'Asia/Tokyo')::date - 29,'192.0.2.1',3)");
    await client.query("INSERT INTO visitor_ip_daily(day,ip,page_views) VALUES((now() AT TIME ZONE 'Asia/Tokyo')::date - 30,'192.0.2.99',100)");
    const result = await stats.readVisitorStats(client);
    assert.equal(result.uniqueIps, 2);
    assert.equal(result.pageViews, 6);
    assert.equal(result.rows.find(x => x.ip === '192.0.2.1').pageViews, 5);
    assert.equal((await client.query('SELECT COUNT(*)::integer AS n FROM visitor_ip_daily')).rows[0].n, 3);
    assert.ok(result.rows.every(x => x.lastSeen.endsWith('Z')));
    for (let i=1; i<=110; i++) await stats.recordVisitorPageView(client, '203.0.113.'+i);
    const top = await stats.readVisitorStats(client);
    assert.equal(top.uniqueIps, 112);
    assert.equal(top.rows.length, 100);
    await client.query('TRUNCATE analytics_events, visitor_ip_daily RESTART IDENTITY');
    const guard = load('src/lib/request-guard.ts', { './visitor-analytics': stats });
    let authenticated = false;
    const route = load('src/app/api/analytics/route.ts', {
      '../../../lib/postgres': database,
      '../../../lib/admin-auth': { isAdminAuthenticated: async () => authenticated },
      '../../../lib/visitor-analytics': stats,
      '../../../lib/request-guard': guard,
    });
    const denied = await route.GET();
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.ok(!(await denied.text()).includes('192.0.2'));
    const post = (eventType, ip) => route.POST(new Request('http://localhost/api/analytics', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(ip ? {'x-real-ip':ip} : {}) },
      body: JSON.stringify({eventType, toolName:'test', ip:'198.51.100.99'}),
    }));
    assert.equal((await post('page_view','192.0.2.1')).status, 200);
    assert.equal((await post('page_view',null)).status, 200);
    assert.equal((await post('tool_use','192.0.2.2')).status, 200);
    authenticated = true;
    const response = await route.GET();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.equal(data.pageViews, 2);
    assert.equal(data.toolUses, 1);
    assert.equal(data.visitorStats.uniqueIps, 1);
    assert.equal(data.visitorStats.rows[0].ip, '192.0.2.1');
    assert.equal(data.visitorStats.rows[0].pageViews, 1);
    assert.equal(data.timeZone, 'Asia/Tokyo');
    const today = (await client.query("SELECT to_char(now() AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS day")).rows[0].day;
    assert.deepEqual(data.dailyToolUses, [{date: today, toolName: 'test', uses: 1}]);
    delete process.env.ANALYTICS_TRUST_PROXY;
    assert.equal((await post('page_view','192.0.2.3')).status, 200);
    assert.equal((await stats.readVisitorStats(client)).uniqueIps, 1);
    const countEvents = async () => (await client.query('SELECT COUNT(*)::integer AS n FROM analytics_events')).rows[0].n;
    const rowsBefore = await countEvents();
    const raw = body => route.POST(new Request('http://localhost/api/analytics', {method:'POST',body}));
    assert.equal((await raw('x'.repeat(4097))).status,413);
    assert.equal((await raw('{')).status,400);
    assert.equal((await raw('null')).status,400);
    assert.equal((await raw(JSON.stringify({eventType:'tool_use',toolName:'x'.repeat(129)}))).status,400);
    assert.equal(await countEvents(),rowsBefore);
    process.env.ANALYTICS_TRUST_PROXY = 'true';
    for(let i=0;i<60;i++) assert.equal((await post('page_view','192.0.2.100')).status,200);
    const limited = await post('page_view','192.0.2.100');
    assert.equal(limited.status,429);
    assert.ok(Number(limited.headers.get('retry-after'))>0);
    assert.equal(await countEvents(),rowsBefore+60);
    // Force the second write to fail and verify the first write is rolled back.
    await client.query("ALTER TABLE visitor_ip_daily ADD CONSTRAINT reject_test_ip CHECK (ip <> '192.0.2.200')");
    assert.equal((await post('page_view','192.0.2.200')).status, 500);
    assert.equal(await countEvents(),rowsBefore+60);
    assert.equal((await post('page_view','192.0.2.201')).status, 200);
    assert.equal(await countEvents(),rowsBefore+61);
    console.log('PASS: proxy gate, IP normalization, forged headers/body, 30-day retention, aggregation, top-100 summary, auth protection, async route integration and transaction rollback (in-memory PostgreSQL only).');
  } finally {
    if (previousProxy === undefined) delete process.env.ANALYTICS_TRUST_PROXY;
    else process.env.ANALYTICS_TRUST_PROXY = previousProxy;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode=1; });
