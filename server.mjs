// On-demand image service: asks the Meta AI contact inside WhatsApp for an image,
// covers the corner mark with a badge and returns the JPEG. Separate from the live bot.
import http from 'http';
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import sharp from 'sharp';
import pino from 'pino';
import * as B from './vendor/baileys/lib/index.js';

const makeWASocket = B.default || B.makeWASocket;
const { useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion, Browsers } = B;
const PORT = +(process.env.PORT || 10000);
const API_KEY = process.env.API_KEY || '';
const BOT = process.env.BOT_JID || '867051314767696@bot';
const AUTH_DIR = '/tmp/auth';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 2 });
const logger = pino({ level: 'silent' });
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---- session store in Postgres (survives sleep / redeploy) ----
await pool.query('create table if not exists metaimg_auth (name text primary key, data text not null, updated timestamptz default now())');
async function restore() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const r = await pool.query('select name, data from metaimg_auth');
  for (const row of r.rows) fs.writeFileSync(path.join(AUTH_DIR, row.name), row.data);
  log('restored auth files', r.rowCount);
  return r.rowCount;
}
const synced = new Map();
async function persist() {
  let n = 0;
  for (const f of fs.readdirSync(AUTH_DIR)) {
    const p = path.join(AUTH_DIR, f);
    const st = fs.statSync(p);
    const sig = st.mtimeMs + ':' + st.size;
    if (synced.get(f) === sig) continue;
    const data = fs.readFileSync(p, 'utf8');
    await pool.query('insert into metaimg_auth(name,data,updated) values($1,$2,now()) on conflict(name) do update set data=excluded.data, updated=now()', [f, data]);
    synced.set(f, sig); n++;
  }
  if (n) log('persisted files', n);
}
const rows = await restore();
for (const f of fs.readdirSync(AUTH_DIR)) { const st = fs.statSync(path.join(AUTH_DIR, f)); synced.set(f, st.mtimeMs + ':' + st.size); }
if (!rows) log('NO SESSION IN DB: needs pairing');
const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

// ---- WhatsApp connection ----
let sock = null, open = false, lastErr = '', waiters = [];
const pending = []; // image waiters
async function start() {
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({ version, auth: state, logger, browser: Browsers.macOS('Chrome'), printQRInTerminal: false, syncFullHistory: false });
  sock.ev.on('creds.update', async () => { await saveCreds(); persist().catch(e => log('persist err', e.message)); });
  sock.ev.on('connection.update', (u) => {
    if (u.connection) log('conn', u.connection, u.lastDisconnect?.error?.message || '');
    if (u.connection === 'open') { open = true; waiters.splice(0).forEach(f => f(true)); }
    if (u.connection === 'close') {
      open = false;
      const code = u.lastDisconnect?.error?.output?.statusCode;
      lastErr = String(code || '');
      if (code === DisconnectReason.loggedOut) log('LOGGED OUT: needs new pairing'); else setTimeout(start, 2000);
    }
  });
  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages) {
      const jid = m.key.remoteJid || '';
      if (jid !== BOT || m.key.fromMe) continue;
      const mm = m.message || {};
      const txt = mm.conversation || mm.extendedTextMessage?.text || mm.imageMessage?.caption || '';
      for (const w of pending.slice()) {
        if (mm.imageMessage) {
          try { const buf = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }); w.done({ image: buf, caption: txt }); } catch (e) { w.done({ error: 'download ' + e.message }); }
        } else if (txt && Date.now() - w.t0 > 3000) { w.texts.push(txt); }
      }
    }
  });
}
start();
const waitOpen = (ms) => open ? Promise.resolve(true) : new Promise(r => { const t = setTimeout(() => r(false), ms); waiters.push(v => { clearTimeout(t); r(v); }); });

// ---- watermark cover ----
const BADGE = fs.readFileSync(new URL('./badge.png', import.meta.url));
async function cover(buf) {
  const img = sharp(buf);
  const { width: w, height: h } = await img.metadata();
  const k = w / 804;
  const bw = Math.round(205 * k), bh = Math.round(58 * k);
  const left = Math.round(w - bw - 24 * k), top = Math.round(h - bh - 28 * k);
  const badge = await sharp(BADGE).resize(bw, bh).png().toBuffer();
  // soften the area under the badge first so no trace of the old mark shows at the edges
  const pad = Math.round(8 * k);
  const rx = Math.max(0, left - pad), ry = Math.max(0, top - pad), rw = Math.min(w - rx, bw + 2 * pad), rh = Math.min(h - ry, bh + 2 * pad);
  const blur = await sharp(buf).extract({ left: rx, top: ry, width: rw, height: rh }).blur(14).toBuffer();
  return sharp(buf).composite([{ input: blur, left: rx, top: ry }, { input: badge, left, top }]).jpeg({ quality: 92 }).toBuffer();
}

// ---- request queue (one at a time) ----
let chain = Promise.resolve();
function makeImage(prompt, raw) {
  const job = chain.then(async () => {
    if (!(await waitOpen(60000))) return { status: 503, body: { error: 'not connected', lastErr } };
    const w = { t0: Date.now(), texts: [] };
    const p = new Promise(res => { w.done = res; setTimeout(() => res({ timeout: true }), 100000); });
    pending.push(w);
    try {
      await sock.sendMessage(BOT, { text: prompt });
      const r = await p;
      if (r.image) { const img = raw ? r.image : await cover(r.image); persist().catch(() => {}); return { status: 200, image: img, caption: r.caption }; }
      return { status: 502, body: { error: r.error || (r.timeout ? 'timeout' : 'no image'), text: w.texts.join('\n').slice(0, 500) } };
    } finally { pending.splice(pending.indexOf(w), 1); }
  });
  chain = job.catch(() => {});
  return job;
}

// ---- http ----
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/health') return json(200, { ok: true, connected: open, session: rows > 0 || fs.existsSync(AUTH_DIR + '/creds.json') });
  const auth = (req.headers.authorization || '') === 'Bearer ' + API_KEY && API_KEY;
  if (!auth) return json(401, { error: 'unauthorized' });
  if (u.pathname === '/import' && req.method === 'POST') {
    if (state.creds.registered) return json(409, { error: 'already registered' });
    let body = ''; for await (const c of req) body += c;
    const files = JSON.parse(body); let n = 0;
    for (const [name, data] of Object.entries(files)) {
      if (!/^[\w.-]+$/.test(name)) continue;
      await pool.query('insert into metaimg_auth(name,data,updated) values($1,$2,now()) on conflict(name) do update set data=excluded.data, updated=now()', [name, data]); n++;
    }
    json(200, { imported: n, restarting: true }); setTimeout(() => process.exit(0), 500); return;
  }
  if (u.pathname === '/pair' && req.method === 'POST') {
    let body = ''; for await (const c of req) body += c;
    const { phone, code } = JSON.parse(body || '{}');
    if (state.creds.registered) return json(409, { error: 'already registered' });
    try { const c = await sock.requestPairingCode(String(phone), code || undefined); return json(200, { code: c }); } catch (e) { return json(500, { error: e.message }); }
  }
  if (u.pathname === '/image' && req.method === 'POST') {
    let body = ''; for await (const c of req) body += c;
    let j; try { j = JSON.parse(body); } catch { return json(400, { error: 'bad json' }); }
    if (!j.prompt || typeof j.prompt !== 'string') return json(400, { error: 'prompt required' });
    const r = await makeImage(j.prompt.slice(0, 800), !!j.raw);
    if (r.image) { res.writeHead(200, { 'content-type': 'image/jpeg', 'x-caption': encodeURIComponent((r.caption || '').slice(0, 300)) }); return res.end(r.image); }
    return json(r.status, r.body);
  }
  if (u.pathname === '/read' && req.method === 'POST') {
    let body = ''; for await (const c of req) body += c;
    let j; try { j = JSON.parse(body); } catch { return json(400, { error: 'bad json' }); }
    let t; try { t = new URL(String(j.url || '')); } catch { return json(400, { error: 'bad url' }); }
    if (!/^https?:$/.test(t.protocol)) return json(400, { error: 'bad url' });
    const h = { accept: 'text/plain', 'x-timeout': '20' }; if (j.key) h.authorization = 'Bearer ' + String(j.key).slice(0, 200);
    try { const r = await fetch('https://r.jina.ai/' + t.href, { headers: h, signal: AbortSignal.timeout(28000) }); const txt = await r.text(); res.writeHead(r.status, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(txt.slice(0, 400000)); }
    catch (e) { return json(504, { error: 'read failed' }); }
  }
  json(404, { error: 'not found' });
}).listen(PORT, () => log('listening', PORT));

const bye = async () => { try { await persist(); } catch {} process.exit(0); };
process.on('SIGTERM', bye); process.on('SIGINT', bye);
setInterval(() => persist().catch(() => {}), 120000);
