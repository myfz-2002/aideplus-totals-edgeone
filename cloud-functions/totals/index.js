import crypto from 'node:crypto';
import pg from 'pg';

// EdgeOne Pages Cloud Functions / Node runtime
// 路由：/totals
// 静态首页：/index.html
// 数据库：PostgreSQL，环境变量 DATABASE_URL
// 密钥：APP_KEY_B64（必须与 Android DeviceStatsClient.java 一致）

const { Pool } = pg;
const TZ_OFFSET = 8 * 3600;
const DEFAULT_TREND_DAYS = 14;

let pool = null;
let schemaPromise = null;

function env(context) {
  return (context && context.env) || process.env || {};
}

function getPool(context) {
  const e = env(context);
  const dbUrl = e.DATABASE_URL || e.POSTGRES_URL || e.PG_CONNECTION_STRING;
  if (!dbUrl) throw new Error('DATABASE_URL is not configured');
  if (!pool) {
    pool = new Pool({
      connectionString: dbUrl,
      max: 3,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 5000,
    });
    pool.on('error', () => {});
  }
  return pool;
}

async function ensureSchema(p) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await p.query(`
        CREATE TABLE IF NOT EXISTS devices (
          device_id TEXT PRIMARY KEY,
          first_seen BIGINT NOT NULL,
          last_seen BIGINT NOT NULL,
          first_version TEXT,
          last_version TEXT,
          platform TEXT
        )
      `);
      await p.query(`
        CREATE TABLE IF NOT EXISTS daily_active (
          date TEXT NOT NULL,
          device_id TEXT NOT NULL,
          version TEXT,
          PRIMARY KEY (date, device_id)
        )
      `);
      await p.query(`
        CREATE TABLE IF NOT EXISTS launches (
          id BIGSERIAL PRIMARY KEY,
          device_id TEXT NOT NULL,
          version TEXT,
          event TEXT NOT NULL,
          ts BIGINT NOT NULL
        )
      `);
      await p.query(`
        CREATE TABLE IF NOT EXISTS online (
          device_id TEXT PRIMARY KEY,
          last_seen BIGINT NOT NULL,
          version TEXT,
          session_id TEXT
        )
      `);
      await p.query(`
        CREATE TABLE IF NOT EXISTS version_changes (
          id BIGSERIAL PRIMARY KEY,
          device_id TEXT NOT NULL,
          old_version TEXT,
          new_version TEXT,
          changed_at BIGINT NOT NULL,
          direction TEXT
        )
      `);
      await p.query(`
        CREATE TABLE IF NOT EXISTS events (
          id BIGSERIAL PRIMARY KEY,
          device_id TEXT NOT NULL,
          name TEXT,
          label TEXT,
          value DOUBLE PRECISION,
          page TEXT,
          version TEXT,
          session_id TEXT,
          ts BIGINT NOT NULL
        )
      `);
      await p.query(`
        CREATE TABLE IF NOT EXISTS meta (
          k TEXT PRIMARY KEY,
          v TEXT,
          updated_at BIGINT
        )
      `);
      await p.query('CREATE INDEX IF NOT EXISTS idx_launches_ts ON launches(ts)');
      await p.query('CREATE INDEX IF NOT EXISTS idx_daily_date ON daily_active(date)');
      await p.query('CREATE INDEX IF NOT EXISTS idx_devices_first ON devices(first_seen)');
      await p.query('CREATE INDEX IF NOT EXISTS idx_version_changes_at ON version_changes(changed_at)');
      await p.query('CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts)');
      await p.query('CREATE INDEX IF NOT EXISTS idx_online_seen ON online(last_seen)');
    })().catch((e) => {
      schemaPromise = null;
      throw e;
    });
  }
  return schemaPromise;
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function todayStr(now) {
  return new Date((now + TZ_OFFSET) * 1000).toISOString().slice(0, 10);
}

function dayStartSec(dateStr) {
  const p = dateStr.split('-').map(Number);
  return Math.floor(Date.UTC(p[0], p[1] - 1, p[2]) / 1000) - TZ_OFFSET;
}

function dateList(days, now) {
  const today = todayStr(now);
  const base = dayStartSec(today);
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    out.push(new Date((base - i * 86400 + TZ_OFFSET) * 1000).toISOString().slice(0, 10));
  }
  return out;
}

function clampDays(value, fallback) {
  let n = parseInt(value, 10);
  if (!Number.isFinite(n)) n = fallback;
  if (n < 1) n = 1;
  if (n > 365) n = 365;
  return n;
}

function getKey(context) {
  const e = env(context);
  const key = Buffer.from(e.APP_KEY_B64 || '', 'base64');
  if (key.length !== 32) throw new Error('APP_KEY_B64 must decode to 32 bytes');
  return key;
}

function hmac(prefix, ivB64, dataB64, key) {
  return crypto.createHmac('sha256', key)
    .update(prefix + '|' + ivB64 + '|' + dataB64)
    .digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function decryptPayload(dataB64, ivB64, key) {
  const iv = Buffer.from(ivB64, 'base64');
  if (iv.length !== 16) throw new Error('bad iv');
  const data = Buffer.from(dataB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function encryptResponse(obj, key) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]).toString('base64');
  const ivB64 = iv.toString('base64');
  return JSON.stringify({ iv: ivB64, data, mac: hmac('r', ivB64, data, key) });
}

function isValidDevice(id) {
  return typeof id === 'string' && /^[A-Za-z0-9._-]{8,256}$/.test(id.trim());
}

function cleanVersion(v) {
  v = String(v || '').trim();
  return /^[A-Za-z0-9._+ -]{1,64}$/.test(v) ? v : '';
}

function compareVersions(a, b) {
  const aa = String(a || '').split(/[._+-]/);
  const bb = String(b || '').split(/[._+-]/);
  const n = Math.max(aa.length, bb.length);
  for (let i = 0; i < n; i++) {
    const x = aa[i] || '';
    const y = bb[i] || '';
    const nx = /^\d+$/.test(x) ? Number(x) : x;
    const ny = /^\d+$/.test(y) ? Number(y) : y;
    if (nx === ny) continue;
    if (typeof nx === 'number' && typeof ny === 'number') return nx < ny ? -1 : 1;
    return String(nx) < String(ny) ? -1 : 1;
  }
  return 0;
}

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36' },
      signal: ctrl.signal,
    });
    if (!r.ok) return '';
    return await r.text();
  } catch (_) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function getLatestVersion(p, context) {
  const e = env(context);
  const ttl = parseInt(e.LATEST_VERSION_TTL || '300', 10) || 300;
  let cached = '';
  try {
    const row = await p.query("SELECT v, updated_at FROM meta WHERE k = 'latest_version'");
    if (row.rows.length) {
      cached = String(row.rows[0].v || '').trim();
      if (cached && nowSec() - Number(row.rows[0].updated_at) < ttl) return cached;
    }
  } catch (_) {}

  const source = e.LATEST_VERSION_SOURCE || 'https://aide.eu.org/';
  const html = await fetchText(source);
  let tag = '';
  let repo = '';

  // 优先从 aide.eu.org 页面代码里的 GitHub release 链接取版本
  let m = html.match(/https?:\/\/github\.com\/([^/"\s<>]+\/[^/"\s<>]+)\/releases\/tag\/([0-9][0-9A-Za-z._-]*)/i);
  if (m) { repo = m[1]; tag = m[2]; }

  if (!tag) {
    m = html.match(/https?:\/\/github\.com\/([^/"\s<>]+\/[^/"\s<>]+)\/releases\/download\/([0-9][0-9A-Za-z._-]*)\//i);
    if (m) { repo = m[1]; tag = m[2]; }
  }

  if (!repo) {
    m = html.match(/https?:\/\/github\.com\/([^/"\s<>]+\/[^/"\s<>]+)\/releases/i);
    if (m) repo = m[1];
  }

  if (!tag && repo) {
    const api = await fetchText('https://api.github.com/repos/' + repo + '/releases/latest');
    try {
      const j = JSON.parse(api);
      if (j && j.tag_name) tag = String(j.tag_name);
    } catch (_) {}
  }

  if (!tag) {
    m = html.match(/版本\s*<b>\s*([0-9][0-9A-Za-z._-]*)\s*<\/b>/);
    if (m) tag = m[1];
  }

  if (tag && /^[0-9][0-9A-Za-z._-]*$/.test(tag)) {
    await p.query(
      "INSERT INTO meta (k, v, updated_at) VALUES ('latest_version', $1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = EXCLUDED.updated_at",
      [tag, nowSec()]
    );
    return tag;
  }

  if (cached) return cached;
  return String(e.LATEST_VERSION || '2.3.5.8-alpha6').trim();
}

async function handleEvent(p, payload, context, forceMetrics = false) {
  const deviceId = typeof payload.device_id === 'string' ? payload.device_id.trim() : '';
  if (!isValidDevice(deviceId)) throw new Error('invalid device_id');

  const event = String(payload.event || 'heartbeat');
  const allowed = ['start', 'heartbeat', 'stats', 'stop', 'custom'];
  if (!allowed.includes(event)) throw new Error('invalid event');

  const version = cleanVersion(payload.version);
  const session = String(payload.session_id || '').slice(0, 128);
  const platform = String(payload.platform || '').slice(0, 100);
  const now = nowSec();
  const today = todayStr(now);

  if (event === 'stop') {
    await p.query('DELETE FROM online WHERE device_id = $1', [deviceId]);
    return { ok: true };
  }

  const oldRes = await p.query('SELECT last_version FROM devices WHERE device_id = $1', [deviceId]);
  const oldVersion = oldRes.rows.length ? (oldRes.rows[0].last_version || '') : '';

  if (!oldRes.rows.length) {
    await p.query(
      'INSERT INTO devices (device_id, first_seen, last_seen, first_version, last_version, platform) VALUES ($1, $2, $2, $3, $3, $4)',
      [deviceId, now, version, platform]
    );
  } else {
    await p.query(
      'UPDATE devices SET last_seen = $2, last_version = $3, platform = $4 WHERE device_id = $1',
      [deviceId, now, version, platform]
    );
    if (version && oldVersion && version !== oldVersion) {
      const dir = compareVersions(version, oldVersion) < 0 ? 'downgrade' : 'upgrade';
      await p.query(
        'INSERT INTO version_changes (device_id, old_version, new_version, changed_at, direction) VALUES ($1, $2, $3, $4, $5)',
        [deviceId, oldVersion, version, now, dir]
      );
    }
  }

  const jobs = [
    p.query(
      'INSERT INTO online (device_id, last_seen, version, session_id) VALUES ($1, $2, $3, $4) ON CONFLICT (device_id) DO UPDATE SET last_seen = EXCLUDED.last_seen, version = EXCLUDED.version, session_id = EXCLUDED.session_id',
      [deviceId, now, version, session]
    ),
    p.query(
      'INSERT INTO daily_active (date, device_id, version) VALUES ($1, $2, $3) ON CONFLICT (date, device_id) DO UPDATE SET version = EXCLUDED.version',
      [today, deviceId, version]
    ),
  ];

  if (event === 'start') {
    jobs.push(p.query("INSERT INTO launches (device_id, version, event, ts) VALUES ($1, $2, 'start', $3)", [deviceId, version, now]));
  }

  if (event === 'custom') {
    jobs.push(p.query(
      'INSERT INTO events (device_id, name, label, value, page, version, session_id, ts) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        deviceId,
        String(payload.name || '').slice(0, 64),
        String(payload.label || '').slice(0, 128),
        Number(payload.value || 0),
        String(payload.page || '').slice(0, 128),
        version,
        session,
        now,
      ]
    ));
  }

  await Promise.all(jobs);

  if (forceMetrics || event === 'stats') {
    return await getMetrics(p, context);
  }
  return { ok: true };
}

async function handleBatch(p, payload, context) {
  if (!Array.isArray(payload.events)) return await handleEvent(p, payload, context, true);
  let last = { ok: true };
  for (const ev of payload.events) {
    if (!ev || typeof ev !== 'object') continue;
    ev.device_id = ev.device_id || payload.device_id;
    ev.version = ev.version || payload.version;
    ev.session_id = ev.session_id || payload.session_id;
    ev.platform = ev.platform || payload.platform;
    last = await handleEvent(p, ev, context, false);
  }
  last = await getMetrics(p, context);
  return last;
}

async function getMetrics(p, context) {
  const e = env(context);
  const now = nowSec();
  const today = todayStr(now);
  const latest = await getLatestVersion(p, context);
  const windowSec = parseInt(e.ONLINE_WINDOW || '300', 10) || 300;
  const days = clampDays(e.TREND_DAYS || DEFAULT_TREND_DAYS, DEFAULT_TREND_DAYS);

  const totals = await p.query(
    `SELECT
       (SELECT COUNT(*) FROM devices) AS total_devices,
       (SELECT COUNT(*) FROM daily_active WHERE date = $1) AS dau_today,
       (SELECT COUNT(*) FROM online WHERE last_seen >= $2) AS concurrent,
       (SELECT COUNT(*) FROM launches WHERE event = 'start') AS total_launches,
       (SELECT COUNT(*) FROM events) AS custom_events_total,
       (SELECT COUNT(*) FROM devices WHERE last_version = $3) AS new_version_devices,
       (SELECT COUNT(*) FROM version_changes WHERE direction = 'upgrade') AS upgrades_total,
       (SELECT COUNT(*) FROM version_changes WHERE direction = 'downgrade') AS downgrades_total`,
    [today, now - windowSec, latest]
  );
  const t = totals.rows[0] || {};
  const totalDevices = Number(t.total_devices || 0);
  const newVersionDevices = latest ? Number(t.new_version_devices || 0) : 0;
  const oldVersionDevices = totalDevices - newVersionDevices;

  const labels = dateList(days, now);
  const startDate = labels[0];
  const startSec = dayStartSec(startDate);

  const dailyRows = await p.query(
    'SELECT date, COUNT(*)::int AS dau, SUM(CASE WHEN version = $2 THEN 1 ELSE 0 END)::int AS new_version FROM daily_active WHERE date >= $1 GROUP BY date',
    [startDate, latest]
  );
  const launchRows = await p.query(
    "SELECT FLOOR((ts + 28800) / 86400)::bigint AS day, COUNT(*)::int AS c FROM launches WHERE event = 'start' AND ts >= $1 GROUP BY day",
    [startSec]
  );
  const newDeviceRows = await p.query(
    'SELECT FLOOR((first_seen + 28800) / 86400)::bigint AS day, COUNT(*)::int AS c FROM devices WHERE first_seen >= $1 GROUP BY day',
    [startSec]
  );
  const changeRows = await p.query(
    "SELECT FLOOR((changed_at + 28800) / 86400)::bigint AS day, direction, COUNT(*)::int AS c FROM version_changes WHERE changed_at >= $1 GROUP BY day, direction",
    [startSec]
  );

  const dayKey = (v) => new Date(Number(v) * 86400000).toISOString().slice(0, 10);
  const dailyMap = new Map();
  for (const r of dailyRows.rows) dailyMap.set(r.date, r);
  const launchMap = new Map();
  for (const r of launchRows.rows) launchMap.set(dayKey(r.day), Number(r.c));
  const newDeviceMap = new Map();
  for (const r of newDeviceRows.rows) newDeviceMap.set(dayKey(r.day), Number(r.c));
  const upgradeMap = new Map();
  const downgradeMap = new Map();
  for (const r of changeRows.rows) {
    const d = dayKey(r.day);
    if (r.direction === 'upgrade') upgradeMap.set(d, Number(r.c));
    if (r.direction === 'downgrade') downgradeMap.set(d, Number(r.c));
  }

  const trend = labels.map((date) => {
    const r = dailyMap.get(date);
    const dau = r ? Number(r.dau) : 0;
    const newVer = r && latest ? Number(r.new_version) : 0;
    return {
      date,
      dau,
      launches: launchMap.get(date) || 0,
      new_devices: newDeviceMap.get(date) || 0,
      new_version: newVer,
      old_version: dau - newVer,
      upgrades: upgradeMap.get(date) || 0,
      downgrades: downgradeMap.get(date) || 0,
    };
  });

  const versionRows = await p.query(
    "SELECT last_version AS version, COUNT(*)::int AS c FROM devices WHERE last_version IS NOT NULL AND last_version != '' GROUP BY last_version ORDER BY c DESC LIMIT 10"
  );

  return {
    ok: true,
    server_time: new Date(now * 1000).toISOString(),
    latest_version: latest,
    total_devices: totalDevices,
    dau_today: Number(t.dau_today || 0),
    concurrent: Number(t.concurrent || 0),
    total_launches: Number(t.total_launches || 0),
    custom_events_total: Number(t.custom_events_total || 0),
    new_version_devices: newVersionDevices,
    old_version_devices: oldVersionDevices,
    upgrades_total: Number(t.upgrades_total || 0),
    downgrades_total: Number(t.downgrades_total || 0),
    version_distribution: versionRows.rows,
    trend,
  };
}

function htmlDashboard(metrics) {
  const data = JSON.stringify(metrics).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AIDE+ 平台统计</title>
<style>
body{margin:0;background:#0f172a;color:#e2e8f0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:1100px;margin:0 auto;padding:24px}
h1{font-size:22px;margin:0 0 16px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:14px}
.card small{color:#94a3b8}.card strong{display:block;font-size:28px;margin-top:6px;color:#f8fafc}
.panel{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:14px;margin-top:16px}
canvas{width:100%;height:320px;display:block}
.legend{display:flex;gap:14px;margin:8px 0;color:#cbd5e1;font-size:12px}
.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px}
.muted{color:#94a3b8}
</style>
</head>
<body>
<div class="wrap">
  <h1>AIDE+ 平台统计</h1>
  <div class="muted" id="status"></div>
  <div class="cards" id="cards" style="margin-top:12px"></div>
  <div class="panel">
    <b>日活 / 启动量走势</b>
    <div class="legend"><span><i style="background:#38bdf8"></i>日活</span><span><i style="background:#a78bfa"></i>启动量</span></div>
    <canvas id="chart" width="1000" height="320"></canvas>
  </div>
</div>
<script>
var DATA = ${data};
function $(id){return document.getElementById(id);}
function drawChart(labels, series) {
  var c = $('chart'), ctx = c.getContext('2d');
  var W = c.width, H = c.height, pad = 40;
  ctx.clearRect(0,0,W,H);
  var max = 1;
  series.forEach(function(s){ s.data.forEach(function(v){ if(v>max)max=v; }); });
  max = Math.ceil(max/5)*5 || 5;
  ctx.strokeStyle='#334155'; ctx.fillStyle='#94a3b8'; ctx.font='11px sans-serif';
  for (var g=0; g<=5; g++) {
    var y = pad + (H-pad*2)*g/5;
    ctx.beginPath(); ctx.moveTo(pad,y); ctx.lineTo(W-pad,y); ctx.stroke();
    ctx.fillText(String(Math.round(max*(5-g)/5)),4,y+4);
  }
  var n=labels.length;
  function xAt(i){ return pad+(W-pad*2)*(n===1?0:i/(n-1)); }
  function yAt(v){ return H-pad-(H-pad*2)*(v/max); }
  for (var i=0;i<n;i+=Math.max(1,Math.ceil(n/8))) { ctx.fillStyle='#94a3b8'; ctx.fillText(labels[i].slice(5),xAt(i)-18,H-10); }
  series.forEach(function(s){
    ctx.strokeStyle=s.color; ctx.lineWidth=2; ctx.beginPath();
    for(var i=0;i<n;i++){ var x=xAt(i),y=yAt(s.data[i]); if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y); }
    ctx.stroke(); ctx.fillStyle=s.color;
    for(var i=0;i<n;i++){ ctx.beginPath(); ctx.arc(xAt(i),yAt(s.data[i]),2,0,Math.PI*2); ctx.fill(); }
  });
}
function render(d) {
  $('status').textContent = '最新版：' + (d.latest_version || '-') + ' · 服务器时间：' + d.server_time;
  var defs = [['设备量','total_devices'],['今日日活','dau_today'],['同时启动','concurrent'],['总启动量','total_launches']];
  $('cards').innerHTML = defs.map(function(x){ return '<div class="card"><small>'+x[0]+'</small><strong>'+d[x[1]]+'</strong></div>'; }).join('');
  var tr = d.trend || [];
  drawChart(tr.map(function(x){return x.date;}), [
    {name:'日活',color:'#38bdf8',data:tr.map(function(x){return x.dau;})},
    {name:'启动量',color:'#a78bfa',data:tr.map(function(x){return x.launches;})}
  ]);
}
render(DATA);
</script>
</body>
</html>`;
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function handlePost(request, context, p, key) {
  const form = new URLSearchParams(await request.text());
  const v = form.get('v') || '';
  const iv = form.get('iv') || '';
  const data = form.get('data') || '';
  const mac = form.get('mac') || '';
  if (v !== '1' || !iv || !data || !mac) throw new Error('bad request');
  const expect = hmac('1', iv, data, key);
  if (!safeEqual(expect, mac)) throw new Error('bad mac');
  const payload = JSON.parse(decryptPayload(data, iv, key));
  const metrics = Array.isArray(payload.events)
    ? await handleBatch(p, payload, context)
    : await handleEvent(p, payload, context, payload.event === 'stats');
  return new Response(encryptResponse(metrics, key), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export default async function onRequest(context) {
  const request = context.request;
  const method = request.method.toUpperCase();
  const url = new URL(request.url);

  try {
    if (method === 'GET' && (url.pathname === '/totals' || url.pathname === '/totals/' || url.pathname === '/totals/index.html')) {
      const p = getPool(context);
      await ensureSchema(p);
      const days = clampDays(url.searchParams.get('days'), parseInt(env(context).TREND_DAYS || String(DEFAULT_TREND_DAYS), 10) || DEFAULT_TREND_DAYS);
      const metrics = await getMetrics(p, context);
      if (url.searchParams.get('format') === 'json') return jsonResponse(metrics);
      return new Response(htmlDashboard(metrics), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    if (method === 'POST' && (url.pathname === '/totals' || url.pathname === '/totals/' || url.pathname === '/totals/index.html' || url.pathname === '/totals/api')) {
      const p = getPool(context);
      await ensureSchema(p);
      return await handlePost(request, context, p, getKey(context));
    }

    return jsonResponse({ ok: false, error: 'not found' }, 404);
  } catch (err) {
    if (method === 'POST') {
      try {
        return new Response(encryptResponse({ ok: false, error: err.message || 'internal error' }, getKey(context)), {
          status: 400,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      } catch (_) {
        return jsonResponse({ ok: false, error: 'configuration error' }, 500);
      }
    }
    return new Response('<!doctype html><meta charset="utf-8"><h2>统计服务错误</h2><pre>' + String(err.message || err).replace(/</g, '&lt;') + '</pre>', {
      status: 500,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
}
