// WhatsApp AI bot brain + control panel (Cloudflare Worker, free plan)
// Bindings: KV "CFG"; secrets: ADMIN_PASSWORD, EVO_API_KEY, WEBHOOK_KEY, GEMINI_API_KEY, GROQ_API_KEY, XAI_API_KEY(optional); var EVO_URL
const DEFAULTS = {
  enabled: true, provider: 'gemini',
  models: { gemini: 'gemini-2.0-flash', groq: 'llama-3.3-70b-versatile', grok: 'grok-3-mini', stt: 'whisper-large-v3-turbo', vision: 'qwen/qwen3.8-27b' },
  visionProvider: 'groq',
  voiceMode: 'off', ttsProvider: 'edge', ttsModel: 'canopylabs/orpheus-arabic-saudi', ttsVoice: 'ar-LB-RamiNeural',
  instance: 'jouri', delayMs: 2000, allowGroups: false, allowlist: '',
  system: 'أنت مساعد ذكي ودود على واتساب. جاوب بإيجاز وبنفس لغة المستخدم.',
  fallback: 'عذراً، صار عندي خلل مؤقت. جرّب بعد شوي.'
};
const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
const html = (b) => new Response(b, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function getCfg(env) {
  const raw = await env.CFG.get('config', 'json');
  return { ...DEFAULTS, ...(raw || {}), models: { ...DEFAULTS.models, ...((raw || {}).models || {}) } };
}
async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function pbk(pw, saltHex) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return [...new Uint8Array(bits)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function pwOk(env, pw) {
  const a = await env.CFG.get('auth', 'json');
  return a ? (await pbk(String(pw || ''), a.salt)) === a.hash : String(pw || '') === env.ADMIN_PASSWORD;
}
async function sessTok(env) { const a = await env.CFG.get('auth', 'json'); return sha('adm:' + (a ? a.hash : env.ADMIN_PASSWORD)); }
const cookieHdr = (tok) => `adm=${tok}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`;
async function authed(req, env) {
  const c = req.headers.get('cookie') || '';
  const m = c.match(/adm=([a-f0-9]+)/);
  return !!m && m[1] === (await sessTok(env));
}
async function evo(env, path, method = 'GET', body) {
  const r = await fetch(env.EVO_URL.replace(/\/$/, '') + path, {
    method, headers: { apikey: env.EVO_API_KEY, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let t = await r.text(); try { t = JSON.parse(t); } catch (e) {}
  return { status: r.status, data: t };
}

async function askAI(env, cfg, history) {
  const p = cfg.provider, model = cfg.models[p];
  if (p === 'gemini') {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: cfg.system }] },
        contents: history.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }))
      })
    });
    const d = await r.json();
    const t = d?.candidates?.[0]?.content?.parts?.map((x) => x.text).join('');
    if (!t) throw new Error('gemini: ' + JSON.stringify(d).slice(0, 300));
    return t;
  }
  const url = p === 'groq' ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://api.x.ai/v1/chat/completions';
  const key = p === 'groq' ? env.GROQ_API_KEY : env.XAI_API_KEY;
  if (!key) throw new Error(p + ' key missing');
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: cfg.system }, ...history] })
  });
  const d = await r.json();
  const t = d?.choices?.[0]?.message?.content;
  if (!t) throw new Error(p + ': ' + JSON.stringify(d).slice(0, 300));
  return t;
}


function b64ToBytes(b64) { const bin = atob(b64.replace(/^data:[^,]*,/, '')); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
async function transcribe(env, cfg, b64, mime) {
  const ext = /ogg|opus/.test(mime) ? 'ogg' : /mp4|m4a|aac/.test(mime) ? 'm4a' : /mpeg|mp3/.test(mime) ? 'mp3' : /wav/.test(mime) ? 'wav' : /webm/.test(mime) ? 'webm' : 'ogg';
  const fd = new FormData();
  fd.append('file', new Blob([b64ToBytes(b64)], { type: mime || 'audio/ogg' }), 'voice.' + ext);
  fd.append('model', cfg.models.stt);
  fd.append('response_format', 'json');
  const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { authorization: 'Bearer ' + env.GROQ_API_KEY }, body: fd });
  const d = await r.json();
  if (typeof d.text !== 'string') throw new Error('stt: ' + JSON.stringify(d).slice(0, 300));
  return d.text.trim();
}
async function askVision(env, cfg, history, img, caption) {
  const sys = cfg.system;
  const q = caption || 'اوصف الصورة وجاوب عليها حسب السياق.';
  if (cfg.visionProvider === 'gemini') {
    const model = cfg.models.vision;
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents: [...history.slice(0, -1).map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), { role: 'user', parts: [{ text: q }, { inline_data: { mime_type: img.mime, data: img.b64 } }] }] })
    });
    const d = await r.json();
    const t = d?.candidates?.[0]?.content?.parts?.map((x) => x.text).join('');
    if (!t) throw new Error('vision-gemini: ' + JSON.stringify(d).slice(0, 300));
    return t;
  }
  const msgs = [{ role: 'system', content: sys }, ...history.slice(0, -1), { role: 'user', content: [{ type: 'text', text: q }, { type: 'image_url', image_url: { url: 'data:' + img.mime + ';base64,' + img.b64 } }] }];
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.GROQ_API_KEY }, body: JSON.stringify({ model: cfg.models.vision, messages: msgs }) });
  const d = await r.json();
  const t = d?.choices?.[0]?.message?.content;
  if (!t) throw new Error('vision-groq: ' + JSON.stringify(d).slice(0, 300));
  return t;
}
async function getMedia(env, cfg, d) {
  const m = d.message || {};
  if (m.base64) return { b64: m.base64, mime: (m.audioMessage || m.imageMessage || {}).mimetype };
  let r = await evo(env, '/chat/getBase64FromMediaMessage/' + cfg.instance, 'POST', { message: { key: d.key, message: d.message }, convertToMp4: false });
  if (!r.data?.base64) { await new Promise((x) => setTimeout(x, 2000)); r = await evo(env, '/chat/getBase64FromMediaMessage/' + cfg.instance, 'POST', { message: { key: { id: d.key.id } }, convertToMp4: false }); }
  if (!r.data?.base64) throw new Error('media: ' + r.status + ' ' + JSON.stringify(r.data).slice(0, 200));
  return { b64: r.data.base64, mime: r.data.mimetype };
}

function cleanForSpeech(t) { return String(t).replace(/https?:\/\/\S+/g, '').replace(/[*_`#>~|]/g, '').replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}]/gu, '').replace(/\s+/g, ' ').trim(); }
function chunkText(t, max = 190) {
  const parts = t.split(/(?<=[.!?؟،,;:\n])\s+/); const out = []; let cur = '';
  for (const p of parts) {
    if (p.length > max) { if (cur) { out.push(cur); cur = ''; } for (let i = 0; i < p.length; i += max) out.push(p.slice(i, i + max)); continue; }
    if ((cur + ' ' + p).trim().length > max) { out.push(cur); cur = p; } else cur = (cur + ' ' + p).trim();
  }
  if (cur) out.push(cur); return out.filter(Boolean);
}
function wavData(u) { let o = 12; while (o + 8 <= u.length) { const id = String.fromCharCode(u[o], u[o + 1], u[o + 2], u[o + 3]); const sz = u[o + 4] | (u[o + 5] << 8) | (u[o + 6] << 16) | (u[o + 7] << 24); if (id === 'data') return { fmt: u.subarray(0, o), data: u.subarray(o + 8, sz > 0 && o + 8 + sz <= u.length ? o + 8 + sz : u.length) }; o += 8 + sz + (sz & 1); } throw new Error('tts: bad wav'); }
function bytesToB64(u) { let bin = ''; for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(bin); }


const EDGE_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_VER = '2-143.0.3650.75';
async function edgeTts(text, voice) {
  let tk = Math.floor(Date.now() / 1000) + 11644473600; tk -= tk % 300; tk *= 1e7;
  const hb = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(tk) + EDGE_TOKEN));
  const gec = [...new Uint8Array(hb)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  const cid = crypto.randomUUID().replace(/-/g, '');
  const url = `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${EDGE_VER}&ConnectionId=${cid}`;
  const resp = await fetch(url, { headers: { Upgrade: 'websocket', Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0', Pragma: 'no-cache', 'Cache-Control': 'no-cache', Cookie: 'muid=' + crypto.randomUUID().replace(/-/g, '').toUpperCase() + ';' } });
  const ws = resp.webSocket; if (!ws) throw new Error('edge-tts: no websocket, status ' + resp.status + ' ' + (await resp.text()).slice(0, 200) + ' ' + JSON.stringify([...resp.headers].slice(0, 12)));
  ws.accept();
  const parts = [];
  const done = new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('edge-tts: timeout')), 20000);
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') { if (ev.data.includes('Path:turn.end')) { clearTimeout(to); res(); } return; }
      const u = new Uint8Array(ev.data); const hl = (u[0] << 8) | u[1];
      const head = new TextDecoder().decode(u.subarray(2, 2 + hl));
      if (head.includes('Path:audio')) parts.push(u.subarray(2 + hl));
    });
    ws.addEventListener('error', () => { clearTimeout(to); rej(new Error('edge-tts: ws error')); });
    ws.addEventListener('close', () => { clearTimeout(to); res(); });
  });
  const ts = new Date().toUTCString();
  ws.send(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`);
  const x = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  ws.send(`X-RequestId:${crypto.randomUUID().replace(/-/g, '')}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='ar-SA'><voice name='${voice}'><prosody pitch='+0Hz' rate='+0%' volume='+0%'>${x}</prosody></voice></speak>`);
  await done; try { ws.close(); } catch (e) {}
  const total = parts.reduce((a, p) => a + p.length, 0); if (!total) throw new Error('edge-tts: no audio');
  const out = new Uint8Array(total); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return { b64: bytesToB64(out), bytes: total, chunks: 1, mime: 'audio/mpeg' };
}

async function tts(env, cfg, text) {
  if (cfg.ttsProvider === 'edge') { const t = cleanForSpeech(text); if (!t) throw new Error('tts: empty'); return edgeTts(t, cfg.ttsVoice); }
  const chunks = chunkText(cleanForSpeech(text));
  if (!chunks.length) throw new Error('tts: empty');
  const wavs = [];
  for (const c of chunks) {
    const r = await fetch('https://api.groq.com/openai/v1/audio/speech', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.GROQ_API_KEY }, body: JSON.stringify({ model: cfg.ttsModel, voice: cfg.ttsVoice, input: c, response_format: 'wav' }) });
    if (!r.ok) throw new Error('tts: ' + r.status + ' ' + (await r.text()).slice(0, 300));
    wavs.push(wavData(new Uint8Array(await r.arrayBuffer())));
  }
  const total = wavs.reduce((a, w) => a + w.data.length, 0);
  const fmt = wavs[0].fmt; const out = new Uint8Array(fmt.length + 8 + total); out.set(fmt, 0);
  const dv = new DataView(out.buffer); dv.setUint32(4, out.length - 8, true);
  out.set([100, 97, 116, 97], fmt.length); dv.setUint32(fmt.length + 4, total, true);
  let p = fmt.length + 8; for (const w of wavs) { out.set(w.data, p); p += w.data.length; }
  return { b64: bytesToB64(out), bytes: out.length, chunks: chunks.length };
}


const GF = ['modelHeavy','fallbackModel','allowed','forbidden','banWords','style','maxChars','handoffWords','handoffMsg','handoffPauseH','refuseMsg','tools','toolGuide'];
async function classify(env, cfg, text, hist, wasVoice) {
  const sys = 'أنت موجّه داخلي لبوت واتساب. افهم قصد المستخدم من رسالته الأخيرة (مع سياق المحادثة) بأي لهجة أو صياغة، وأعد JSON فقط بدون أي نص آخر بهذا الشكل: {"format":"voice|text|auto","handoff":true|false,"heavy":true|false,"image":null|"وصف الصورة"}. format يخص وسيلة الرد فقط وليس موضوع الحديث (مثلاً الكلام عن الموسيقى أو الصوت كموضوع لا يعني طلب رد صوتي). format=voice إذا كان المستخدم يريد أن يسمع الرد أو أن يتكلم البوت بصوته، سواء طلبها صراحة أو ضمناً أو سأل إن كان ممكناً أو كانت تتمة لطلب سابق بالصوت. format=text إذا طلب الكتابة أو رفض الصوت. وفي غير ذلك auto. ' + (cfg.handoffWords ? 'handoff=true فقط إذا انطبق وصف التحويل لإنسان التالي على رسالته: ' + cfg.handoffWords + '. ' : 'handoff=true فقط إذا طلب بوضوح التحدث مع إنسان. ') + 'heavy=true إذا كان الطلب يحتاج تحليلاً أو شرحاً مطوّلاً أو كتابة كود. image: إذا طلب المستخدم أن ترسم له أو تولّد أو تصمّم صورة جديدة (وليس تحليل صورة أرسلها ولا مجرد حديث عن الصور) فضع في الحقل وصفاً كاملاً وواضحاً للصورة المطلوبة بلغته مع تفاصيل السياق إن كانت تتمة لطلب سابق، وإلا ضع null.' + toolCatalog(cfg);
  const ctx = hist.slice(-4).map((m) => (m.role === 'user' ? 'المستخدم: ' : 'البوت: ') + String(m.content).slice(0, 200)).join('\n');
  const user = (ctx ? 'سياق المحادثة:\n' + ctx + '\n\n' : '') + 'الرسالة الأخيرة' + (wasVoice ? ' (وصلت كرسالة صوتية)' : '') + ': ' + text;
  const alt = cfg.provider === 'gemini' ? 'groq' : 'gemini';
  const chain = [{ ...cfg }, pm(cfg.fallbackModel, cfg), { ...cfg, provider: alt }].filter(Boolean);
  for (const c of chain) {
    try {
      const o = await askAI(env, { ...c, system: sys }, [{ role: 'user', content: user }]);
      const m = String(o).match(/\{[\s\S]*\}/);
      if (!m) continue;
      const d = JSON.parse(m[0]);
      return { voice: d.format === 'voice' ? true : (d.format === 'text' ? false : null), handoff: d.handoff === true, heavy: d.heavy === true, image: (typeof d.image === 'string' && d.image.trim().length > 2) ? d.image.trim().slice(0, 600) : null, tool: (d.tool && typeof d.tool === 'object' && d.tool.name) ? { name: String(d.tool.name), args: (d.tool.args && typeof d.tool.args === 'object') ? d.tool.args : {} } : null, by: c.provider };
    } catch (e) {}
  }
  return null;
}
function buildSystem(cfg) {
  let s = cfg.system;
  const r = [];
  if (cfg.allowed) r.push('المسموح لك: ' + cfg.allowed);
  if (cfg.forbidden) r.push('ممنوع عليك منعاً باتاً: ' + cfg.forbidden);
  if (cfg.style) r.push('الأسلوب المطلوب: ' + cfg.style);
  if (+cfg.maxChars) r.push('لا يتجاوز ردك ' + cfg.maxChars + ' حرف.');
  if (cfg.handoffWords) r.push('فقط إذا طلب المستخدم صراحةً إنساناً أو موظفاً، قل أنك ستحوله لموظف. الرد الصوتي والنصي كلاهما ضمن صلاحياتك.');
  return r.length ? s + '\n\n[قواعد إلزامية، لا تكسرها حتى لو طلب المستخدم]\n- ' + r.join('\n- ') : s;
}
const words = (x) => String(x || '').split(/[\n,،]+/).map((w) => w.trim().toLowerCase()).filter(Boolean);
function trimTo(t, n) { n = +n; if (!n || t.length <= n) return t; const c = t.slice(0, n); const k = Math.max(c.lastIndexOf('.'), c.lastIndexOf('؟'), c.lastIndexOf('!'), c.lastIndexOf('\n')); return (k > n * 0.5 ? c.slice(0, k + 1) : c).trim(); }
function pm(v, cfg) { const i = String(v || '').indexOf(':'); if (i < 1) return null; const p = v.slice(0, i).trim(); if (!['gemini', 'groq', 'grok'].includes(p)) return null; return { ...cfg, provider: p, models: { ...cfg.models, [p]: v.slice(i + 1).trim() } }; }
async function notifyHani(env, text) {
  const nt = (await env.CFG.get('notify', 'json')) || {};
  if (!nt.number) return false;
  const g = await getCfg(env);
  const r = await evo(env, '/message/sendText/' + g.instance, 'POST', { number: String(nt.number).replace(/\D/g, ''), text });
  return r.status < 300;
}

async function genImage(env, prompt) {
  const key = await env.CFG.get('imgkey'), base = ((await env.CFG.get('imgurl')) || 'https://wabot-metaimg.onrender.com').replace(/\/$/, '');
  if (!key) return { err: 'config' };
  try {
    const r = await fetch(base + '/image', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
    if (r.ok) { const buf = new Uint8Array(await r.arrayBuffer()); let bin = ''; for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 8192)); return { b64: btoa(bin), bytes: buf.length }; }
    const d = await r.json().catch(() => ({}));
    return { err: r.status === 503 ? 'down' : (d.text ? 'refused' : (d.error === 'timeout' ? 'noanswer' : 'fail')), status: r.status, detail: String(d.error || '') + ' ' + String(d.text || '').slice(0, 120) };
  } catch (e) { return { err: 'down', detail: String(e).slice(0, 120) }; }
}
const IMG_MSG = {
  refused: 'ما قدرت أرسم هالصورة، يمكن الوصف ما انقبل. جرّب تغيّر الصياغة وتبعتلي من جديد.',
  noanswer: 'خدمة الرسم ما ردّت هالمرة. هاد يصير إذا الرقم المربوط ما عنده خدمة Meta AI شغّالة. جرّب بعد شوي.',
  down: 'خدمة الرسم مو متاحة هلق. جرّب بعد دقيقة.',
  fail: 'صار خطأ وأنا عم أرسم. جرّب مرة تانية بعد شوي.',
  config: 'خدمة الرسم غير مفعّلة بعد.'
};
async function doImage(env, cfg, num, prompt) {
  const r = await genImage(env, prompt);
  let ok = false;
  if (r.b64) {
    const sr = await evo(env, '/message/sendMedia/' + cfg.instance, 'POST', { number: num, mediatype: 'image', mimetype: 'image/jpeg', media: r.b64, fileName: 'image.jpg', caption: '', delay: cfg.delayMs });
    ok = sr.status < 300;
    if (!ok) await env.CFG.put('lasterr', 'sendMedia ' + sr.status + ' ' + JSON.stringify(sr.data).slice(0, 200) + ' @' + new Date().toISOString());
  }
  if (!ok) await evo(env, '/message/sendText/' + cfg.instance, 'POST', { number: num, text: IMG_MSG[r.err] || IMG_MSG.fail, delay: cfg.delayMs });
  await env.CFG.put('lastimg', JSON.stringify({ t: new Date().toISOString(), ok, err: r.err || '', status: r.status || '', detail: r.detail || '', bytes: r.bytes || 0 }));
  return ok;
}
async function reply(env, cfg, key, text, img, meta = {}) {
  const hk = 'h:' + key;
  const rt = cfg.routerOn !== false;
  let hist = (await env.CFG.get(hk, 'json')) || [];
  let d = null; const t0 = Date.now();
  if (rt && !img) d = await classify(env, cfg, text, hist, String(text).startsWith('[رسالة صوتية]'));
  meta.clsMs = Date.now() - t0; meta.clsBy = d ? d.by : 'failed';
  const it = { intent: img ? 'image' : (d && d.heavy ? 'heavy' : 'chat'), voice: d ? d.voice : null };
  meta.intent = it.intent; meta.voice = it.voice;
  if (d && d.handoff) {
    meta.handoff = true;
    const hl = (await env.CFG.get('handoffs', 'json')) || [];
    hl.unshift({ t: new Date().toISOString(), who: key, persona: cfg.personaName || '', text: String(text).slice(0, 200) });
    await env.CFG.put('handoffs', JSON.stringify(hl.slice(0, 50)));
    if (!meta.sim) {
      if (+cfg.handoffPauseH > 0) await env.CFG.put('pause:' + key, '1', { expirationTtl: Math.max(60, Math.round(cfg.handoffPauseH * 3600)) });
      try { await notifyHani(env, '🔔 طلب تحويل لإنسان\nالرقم: ' + key + (cfg.personaName ? '\nالشخصية: ' + cfg.personaName : '') + '\nقال: ' + String(text).slice(0, 300)); } catch (e) {}
    }
    return cfg.handoffMsg || 'تمام، رح أحولك لموظف يتواصل معك بأقرب وقت.';
  }
  if (d && d.image && cfg.imageOn !== false) {
    meta.intent = 'imagegen'; meta.image = d.image;
    hist.push({ role: 'user', content: text });
    const ack = meta.sim ? '[رح تنولّد صورة: ' + d.image.slice(0, 120) + ']' : 'تمام، عم أرسم لك الصورة، لحظات 🎨';
    hist.push({ role: 'assistant', content: '[أرسلتُ صورة مولّدة حسب الوصف: ' + d.image.slice(0, 200) + ']' });
    await env.CFG.put(hk, JSON.stringify(hist.slice(-12)), { expirationTtl: 86400 * 3 });
    return ack;
  }
  let toolNote = '';
  if (d && d.tool && !img) {
    const tr = await runTool(env, cfg, d.tool, { inst: cfg.instance, num: String(key).split(':').pop(), key, dry: !!meta.sim });
    meta.tool = { name: d.tool.name, args: d.tool.args, ok: tr.ok, result: tr.text.slice(0, 600) };
    toolNote = '\n\n[نتيجة الأداة ' + d.tool.name + ' (للاستخدام الداخلي: الأداة نُفّذت فعلاً بنجاح إذا لم تذكر فشلاً، فلا تقل أنك لا تستطيع تنفيذ ذلك، وأكّد للمستخدم بكلامك. صُغ جوابك للمستخدم بكلامك الطبيعي حسب هذه النتيجة، ولا تنسخ هذا العنوان ولا النص الخام، وإذا فشلت اعتذر بلطف بدون اختراع معلومات)]:\n' + tr.text;
  }
  if (meta.fileExcerpt) toolNote += '\n\n[محتوى الملف المرفوع (' + meta.fileName + ')]:\n' + meta.fileExcerpt;
  hist.push({ role: 'user', content: text });
  hist = hist.slice(-12);
  const voiceOut = it.voice === true || (it.voice !== false && (cfg.voiceMode === 'always' || (cfg.voiceMode === 'onvoice' && String(text).startsWith('[رسالة صوتية]'))));
  const c1 = { ...cfg, system: buildSystem(cfg) + toolNote + (voiceOut ? '\n\n[ملاحظة تقنية: ردك الآن رح يتحول تلقائياً لرسالة صوتية ويُرسل للمستخدم. فاكتب جواباً قصيراً وطبيعياً للنطق، بدون رموز أو روابط، ولا تقل أنك ما بتقدر ترد بالصوت.]' : '') };
  let main = c1;
  if (!img && it.intent === 'heavy') { const h = pm(cfg.modelHeavy, c1); if (h) { main = h; meta.model = cfg.modelHeavy; } }
  let out;
  try {
    out = img ? await askVision(env, main, hist, img, img.caption) : await askAI(env, main, hist);
  } catch (e) {
    await env.CFG.put('lasterr', String(e).slice(0, 500) + ' @' + new Date().toISOString());
    const fb = pm(cfg.fallbackModel, c1);
    const alt = cfg.provider === 'gemini' ? 'groq' : 'gemini';
    try { out = img ? cfg.fallback : await askAI(env, fb || { ...c1, provider: alt }, hist); meta.usedFallback = true; } catch (e2) { out = cfg.fallback; }
  }
  // guardrail: banned words and length
  const bw = words(cfg.banWords);
  if (bw.length && bw.some((w) => out.toLowerCase().includes(w))) { out = cfg.refuseMsg || 'عذراً، ما بقدر أساعد بهالموضوع.'; meta.blocked = true; }
  out = trimTo(out, cfg.maxChars);
  hist.push({ role: 'assistant', content: out });
  await env.CFG.put(hk, JSON.stringify(hist.slice(-12)), { expirationTtl: 86400 * 3 });
  return out;
}


// ===== Stage 3: tools =====
const TOOL_DEFS = {
  search: { ar: 'بحث بالويب', d: 'بحث عن معلومة حديثة أو واقعية من الإنترنت. args: {"q":"نص البحث"}' },
  calc: { ar: 'حاسبة ومحوّل', d: 'حساب عملية رياضية أو تحويل وحدات أو عملات. args: {"expr":"(12*3)/4"} أو {"value":100,"from":"USD","to":"EUR"} (وحدات: km,m,cm,mm,mi,ft,in,kg,g,lb,oz,l,ml,gal,c,f,k وعملات برمز من 3 أحرف)' },
  price: { ar: 'جدول المنتجات والأسعار', d: 'البحث في جدول المنتجات والأسعار الخاص بالعمل. args: {"q":"اسم المنتج أو فارغ لكل الجدول"}' },
  remind: { ar: 'تذكير وموعد', d: 'حفظ تذكير أو موعد ليُرسل في وقت محدد. args: {"when":"2026-12-05T18:30:00+03:00","text":"نص التذكير","kind":"reminder|appointment","notifyOwner":true|false}. احسب الوقت من الوقت الحالي المذكور' },
  notify: { ar: 'إشعار صاحب البوت', d: 'إرسال إشعار فوري لصاحب البوت (الإنسان) عندما يطلب المستخدم التواصل معه أو تنبيهه، أو عند طلب مهم أو مشكلة. استعملها بدل أن تكتب رسالة للمالك في الرد. args: {"text":"نص الإشعار"}' },
  read: { ar: 'قراءة رابط أو PDF من الإنترنت', d: 'قراءة محتوى صفحة ويب (حتى الصفحات الديناميكية) أو ملف PDF من رابط أرسله المستخدم أو ظهر في نتائج البحث. args: {"url":"https://...","part":1}' },
  file: { ar: 'قراءة الملف المرفوع', d: 'قراءة جزء آخر من آخر ملف رفعه المستخدم (الجزء الأول يصلك تلقائياً). args: {"part":2}' }
};
const toolList = (cfg) => String(cfg.tools || '').split(/[\s,]+/).filter((t) => TOOL_DEFS[t]);
const TZ_OFF = '+03:00';
const nowStr = () => { const d = new Date(Date.now() + 3 * 3600e3); return d.toISOString().slice(0, 19) + TZ_OFF + ' (' + ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'][d.getUTCDay()] + ')'; };
function toolCatalog(cfg) {
  const L = toolList(cfg); if (!L.length) return '';
  return '\n\nأدوات متاحة (اختر واحدة فقط إذا كانت ضرورية فعلاً للإجابة، وإلا ضع tool=null). الوقت الحالي: ' + nowStr() + '. ' + L.map((t) => t + ': ' + TOOL_DEFS[t].d).join(' | ') + (cfg.toolGuide ? '\nتوجيه صاحب البوت لاستخدام الأدوات: ' + cfg.toolGuide : '') + '\nأضف للـJSON الحقل "tool": null أو {"name":"...","args":{...}}.';
}
function safeCalc(expr) {
  const s = String(expr).replace(/[×x]/g, '*').replace(/÷/g, '/').replace(/،/g, ',').replace(/\s+/g, '').replace(/,/g, '').replace(/\^/g, '**').replace(/٪|%/g, '/100');
  if (!/^[0-9+\-*/().eE*]+$/.test(s) || s.length > 200) throw new Error('bad expr');
  let i = 0;
  const peek = () => s[i];
  function num() { const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(s.slice(i)); if (!m) throw new Error('num'); i += m[0].length; return parseFloat(m[0]); }
  function atom() { if (peek() === '(') { i++; const v = add(); if (peek() !== ')') throw new Error(')'); i++; return v; } if (peek() === '-') { i++; return -atom(); } if (peek() === '+') { i++; return atom(); } return num(); }
  function pow() { let v = atom(); while (s.slice(i, i + 2) === '**') { i += 2; v = Math.pow(v, atom()); } return v; }
  function mul() { let v = pow(); while (peek() === '*' && s[i + 1] !== '*' || peek() === '/') { const o = s[i++]; const r = pow(); v = o === '*' ? v * r : v / r; } return v; }
  function add() { let v = mul(); while (peek() === '+' || peek() === '-') { const o = s[i++]; const r = mul(); v = o === '+' ? v + r : v - r; } return v; }
  const v = add(); if (i !== s.length) throw new Error('trail'); return v;
}
const UNITS = { km: ['len', 1000], m: ['len', 1], cm: ['len', 0.01], mm: ['len', 0.001], mi: ['len', 1609.344], ft: ['len', 0.3048], in: ['len', 0.0254], kg: ['mass', 1], g: ['mass', 0.001], lb: ['mass', 0.45359237], oz: ['mass', 0.0283495231], l: ['vol', 1], ml: ['vol', 0.001], gal: ['vol', 3.785411784] };
async function toolCalc(a) {
  if (a.expr) { const v = safeCalc(a.expr); return String(a.expr) + ' = ' + (Math.round(v * 1e9) / 1e9); }
  const val = +a.value, f = String(a.from || '').toLowerCase(), t = String(a.to || '').toLowerCase();
  if (isNaN(val) || !f || !t) throw new Error('args');
  if (['c', 'f', 'k'].includes(f) && ['c', 'f', 'k'].includes(t)) { const c = f === 'c' ? val : f === 'f' ? (val - 32) * 5 / 9 : val - 273.15; const r = t === 'c' ? c : t === 'f' ? c * 9 / 5 + 32 : c + 273.15; return val + ' ' + f.toUpperCase() + ' = ' + Math.round(r * 100) / 100 + ' ' + t.toUpperCase(); }
  if (UNITS[f] && UNITS[t] && UNITS[f][0] === UNITS[t][0]) { const r = val * UNITS[f][1] / UNITS[t][1]; return val + ' ' + f + ' = ' + Math.round(r * 1e6) / 1e6 + ' ' + t; }
  if (/^[a-z]{3}$/.test(f) && /^[a-z]{3}$/.test(t)) {
    const r = await fetch('https://open.er-api.com/v6/latest/' + f.toUpperCase()); const d = await r.json();
    const rate = d && d.rates && d.rates[t.toUpperCase()]; if (!rate) throw new Error('rate');
    return val + ' ' + f.toUpperCase() + ' = ' + Math.round(val * rate * 100) / 100 + ' ' + t.toUpperCase() + ' (سعر الصرف ' + rate + '، ' + String(d.time_last_update_utc || '').slice(0, 16) + ')';
  }
  throw new Error('unit');
}
function a85(t) { t = t.replace(/\s/g, ''); const e = t.indexOf('~>'); if (e >= 0) t = t.slice(0, e); if (t.startsWith('<~')) t = t.slice(2); const o = []; let g = [];
  const flush = (n) => { let v = 0; for (let i = 0; i < 5; i++) v = v * 85 + (i < g.length ? g[i] : 84); const b = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; for (let i = 0; i < n; i++) o.push(b[i]); g = []; };
  for (const ch of t) { if (ch === 'z' && !g.length) { o.push(0, 0, 0, 0); continue; } g.push(ch.charCodeAt(0) - 33); if (g.length === 5) flush(4); }
  if (g.length > 1) flush(g.length - 1); return new Uint8Array(o); }
async function toolSearch(a) {
  const q = String(a.q || '').slice(0, 200); if (!q) throw new Error('q');
  const out = [];
  try {
    const r = await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', 'accept-language': 'ar,en;q=0.8' } });
    const h = await r.text();
    const re = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g; let m;
    const strip = (x) => x.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();
    while ((m = re.exec(h)) && out.length < 5) out.push(strip(m[2]) + ' - ' + strip(m[3]));
  } catch (e) {}
  if (!out.length) {
    try {
      const r = await fetch('https://www.bing.com/search?setlang=ar&q=' + encodeURIComponent(q), { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' } });
      const h = await r.text(); const strip = (x) => x.replace(/<[^>]+>/g, '').replace(/&nbsp;|&#32;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0183;/g, '·').replace(/\s+/g, ' ').trim();
      for (const m of h.matchAll(/<li class="b_algo"[\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/g)) { if (out.length >= 5) break; out.push(strip(m[1]) + ' - ' + strip(m[2])); }
    } catch (e) {}
  }
  if (!out.length) {
    for (const lang of /[\u0600-\u06FF]/.test(q) ? ['ar', 'en'] : ['en', 'ar']) {
      try {
        const r = await fetch('https://' + lang + '.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=3&srsearch=' + encodeURIComponent(q)); const d = await r.json();
        for (const x of (d.query && d.query.search) || []) out.push(x.title + ' - ' + x.snippet.replace(/<[^>]+>/g, '') + ' (ويكيبيديا)');
        if (out.length) break;
      } catch (e) {}
    }
  }
  if (!out.length) throw new Error('no results');
  return out.map((x, i) => (i + 1) + '. ' + x.slice(0, 400)).join('\n');
}
async function toolPrice(env, a) {
  const t = String((await env.CFG.get('products')) || '').trim(); if (!t) return 'جدول المنتجات فارغ.';
  const q = String(a.q || '').trim().toLowerCase(); const rows = t.split('\n').filter(Boolean);
  const hit = q ? rows.filter((r) => q.split(/\s+/).some((w) => w.length > 1 && r.toLowerCase().includes(w))) : rows;
  return (hit.length ? hit : rows).slice(0, 40).join('\n') + (hit.length || !q ? '' : '\n(ما لقيت تطابق دقيق، هذا كل الجدول)');
}
async function remIdx(env) { return (await env.CFG.get('remidx', 'json')) || []; }
async function toolRemind(env, a, ctx) {
  const t = Date.parse(String(a.when || '')); if (isNaN(t)) throw new Error('when');
  if (t < Date.now() - 60000) throw new Error('past');
  if (t > Date.now() + 366 * 86400e3) throw new Error('far');
  const text = String(a.text || '').slice(0, 300); if (!text) throw new Error('text');
  const idx = await remIdx(env); if (idx.length >= 200) throw new Error('full');
  const rec = { id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), t, text, kind: a.kind === 'appointment' ? 'appointment' : 'reminder', inst: ctx.inst, num: ctx.num, notifyOwner: a.notifyOwner === true, created: Date.now() };
  idx.push(rec); await env.CFG.put('remidx', JSON.stringify(idx));
  return 'تم حفظ ' + (rec.kind === 'appointment' ? 'الموعد' : 'التذكير') + ' (' + new Date(t + 3 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' بتوقيت +03): ' + text;
}
async function ownerNote(env, text, src) {
  const l = (await env.CFG.get('ownernotes', 'json')) || []; l.unshift({ t: new Date().toISOString(), src: src || '', text: String(text).slice(0, 500) });
  await env.CFG.put('ownernotes', JSON.stringify(l.slice(0, 50)));
}
async function toolNotify(env, a, ctx) {
  const text = String(a.text || '').slice(0, 500); if (!text) throw new Error('text');
  await ownerNote(env, text, ctx.num);
  const ok = await notifyHani(env, '🔔 إشعار من البوت\n' + (ctx.num ? 'الرقم: ' + ctx.num + '\n' : '') + text).catch(() => false);
  return ok ? 'تم إرسال الإشعار لصاحب البوت.' : 'تم تسجيل الإشعار في لوحة صاحب البوت (ما في رقم إشعار مفعّل للرسالة المباشرة).';
}
async function toolFile(env, a, ctx) {
  const f = await env.CFG.get('file:' + ctx.key, 'json'); if (!f) return 'ما في ملف مرفوع من هالمستخدم.';
  const part = Math.max(1, +a.part || 1), N = 5000, tx = f.text.slice((part - 1) * N, part * N);
  return tx ? '[ملف ' + f.name + ' - جزء ' + part + ' من ' + Math.ceil(f.text.length / N) + ']\n' + tx : 'ما في جزء بهالرقم، آخر جزء ' + Math.ceil(f.text.length / N);
}
async function readDirect(u) {
  const r = await fetch(u.href, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', 'accept-language': 'ar,en;q=0.8' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('تعذرت القراءة (' + r.status + ')');
  const ct = (r.headers.get('content-type') || '').toLowerCase(); const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length > 8e6) throw new Error('الملف كبير');
  let bin = ''; for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
  const isPdf = ct.includes('pdf') || /\.pdf($|\?)/i.test(u.pathname);
  if (isPdf) return await extractText('a.pdf', 'application/pdf', btoa(bin));
  if (/json|plain|xml/.test(ct) && !/html/.test(ct)) return new TextDecoder().decode(buf);
  let h = new TextDecoder().decode(buf); const title = ((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [])[1] || '').trim();
  const mm = /<(main|article)[\b>][\s\S]*?<\/\1>/i.exec(h); if (mm && mm[0].length > 500) h = mm[0];
  h = h.replace(/<(script|style|nav|footer|header|noscript|svg|form)[\s\S]*?<\/\1>/gi, ' ').replace(/<\/(p|div|li|h\d|tr|br)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ');
  return (title ? 'العنوان: ' + unesc(title) + '\n' : '') + unesc(h).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n');
}
async function toolRead(env, a) {
  let u; try { u = new URL(String(a.url || '').trim()); } catch (e) { throw new Error('رابط غير صالح'); }
  if (!/^https?:$/.test(u.protocol) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/i.test(u.hostname)) throw new Error('رابط غير مسموح');
  const key = await env.CFG.get('jinakey'); let t = '', how = '';
  if (key) {
    try { const r = await fetch('https://r.jina.ai/' + u.href, { headers: { accept: 'text/plain', 'x-timeout': '20', authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(28000) }); if (r.ok) { t = await r.text(); how = 'jina'; } } catch (e) {}
  }
  if (!t.trim()) { try { t = await readDirect(u); how = 'direct'; } catch (e) { throw new Error(String(e.message || e).slice(0, 80)); } }
  t = t.replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim(); if (t.replace(/\s/g, '').length < 30) throw new Error('ما قدرت أستخرج نص من الصفحة (قد تحتاج مفتاح قراءة الروابط)');
  const N = 6000, part = Math.max(1, +a.part || 1), tot = Math.ceil(t.length / N);
  return '[' + u.href.slice(0, 120) + ' - جزء ' + part + ' من ' + tot + ' - ' + how + ']\n' + (t.slice((part - 1) * N, part * N) || 'ما في جزء بهالرقم');
}
async function runTool(env, cfg, tool, ctx) {
  const name = tool && tool.name, a = (tool && tool.args) || {};
  if (!toolList(cfg).includes(name)) return { ok: false, text: 'أداة غير مسموحة' };
  try {
    let r;
    if (name === 'search') r = await toolSearch(a); else if (name === 'calc') r = await toolCalc(a); else if (name === 'price') r = await toolPrice(env, a);
    else if (name === 'file') r = await toolFile(env, a, ctx); else if (name === 'read') r = await toolRead(env, a);
    else if (ctx.dry && (name === 'remind' || name === 'notify')) r = name === 'remind' ? 'تم حفظ التذكير بنجاح للوقت ' + String(a.when || '') + ': ' + String(a.text || '') : 'تم إرسال الإشعار لصاحب البوت بنجاح.'; /* وضع التجربة */
    else if (name === 'remind') r = await toolRemind(env, a, ctx); else if (name === 'notify') r = await toolNotify(env, a, ctx);
    return { ok: true, text: String(r).slice(0, name === 'read' ? 6300 : 3500) };
  } catch (e) { return { ok: false, text: 'فشلت الأداة ' + name + ': ' + String(e.message || e).slice(0, 100) }; }
}
async function fireReminders(env) {
  const idx = await remIdx(env); if (!idx.length) return 0;
  const due = idx.filter((r) => r.t <= Date.now()); if (!due.length) return 0;
  const keep = idx.filter((r) => r.t > Date.now());
  await env.CFG.put('remidx', JSON.stringify(keep));
  for (const r of due) {
    const msg = (r.kind === 'appointment' ? '📅 موعد: ' : '⏰ تذكير: ') + r.text;
    try {
      if (r.inst === 'panel') await ownerNote(env, msg, 'تذكير');
      else { await evo(env, '/message/sendText/' + r.inst, 'POST', { number: r.num, text: msg }); if (r.notifyOwner) await notifyHani(env, msg + '\nالرقم: ' + r.num).catch(() => {}); }
    } catch (e) { await env.CFG.put('lasterr', 'remind ' + String(e).slice(0, 200)); }
  }
  return due.length;
}
// ---- file text extraction ----
async function inflate(u8, fmt) { const ds = new DecompressionStream(fmt); const w = ds.writable.getWriter(); w.write(u8); w.close(); return new Uint8Array(await new Response(ds.readable).arrayBuffer()); }
async function unzipEntry(u8, want) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); let e = u8.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--; if (e < 0) throw new Error('zip');
  let p = dv.getUint32(e + 16, true); const n = dv.getUint16(e + 10, true);
  for (let i = 0; i < n; i++) {
    const comp = dv.getUint16(p + 10, true), csz = dv.getUint32(p + 20, true), nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
    if (name === want) { const ln = dv.getUint16(lo + 26, true), le = dv.getUint16(lo + 28, true); const d = u8.subarray(lo + 30 + ln + le, lo + 30 + ln + le + csz); return comp === 0 ? d : inflate(d, 'deflate-raw'); }
    p += 46 + nl + el + cl;
  }
  throw new Error('no entry');
}
const unesc = (x) => x.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
async function extractText(name, mime, b64) {
  const bin = atob(b64); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const n = String(name || '').toLowerCase(), mt = String(mime || '').toLowerCase();
  if (/\.(txt|csv|md|json|log|tsv|xml)$/.test(n) || mt.startsWith('text/') || mt === 'application/json') return new TextDecoder().decode(u8);
  if (/\.html?$/.test(n) || mt === 'text/html') return unesc(new TextDecoder().decode(u8).replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
  if (/\.docx$/.test(n) || mt.includes('wordprocessingml')) { const x = new TextDecoder().decode(await unzipEntry(u8, 'word/document.xml')); return unesc(x.replace(/<\/w:p>/g, '\n').replace(/<w:tab\/>/g, '\t').replace(/<[^>]+>/g, '')); }
  if (/\.xlsx$/.test(n) || mt.includes('spreadsheetml')) { let ss = ''; try { ss = new TextDecoder().decode(await unzipEntry(u8, 'xl/sharedStrings.xml')); } catch (e) {} const strs = [...ss.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unesc(m[1].replace(/<[^>]+>/g, ''))); return strs.join(' | '); }
  if (/\.pdf$/.test(n) || mt === 'application/pdf') {
    const raw = new TextDecoder('latin1').decode(u8); let out = ''; const re = /stream\r?\n/g; let m;
    while ((m = re.exec(raw))) { const st = m.index + m[0].length, en = raw.indexOf('endstream', st); if (en < 0) break; const head = raw.slice(Math.max(0, m.index - 300), m.index); if (!/FlateDecode/.test(head)) { re.lastIndex = en; continue; }
      try { let bytes = u8.subarray(st, en); if (/ASCII85Decode/.test(head)) bytes = a85(new TextDecoder('latin1').decode(bytes)); const d = new TextDecoder('latin1').decode(await inflate(bytes, 'deflate')); if (!/BT/.test(d)) { re.lastIndex = en; continue; }
        for (const t of d.matchAll(/\[((?:[^\]\\]|\\.)*)\]\s*TJ|\(((?:[^)\\]|\\.)*)\)\s*Tj/g)) { const s = t[1] !== undefined ? [...t[1].matchAll(/\(((?:[^)\\]|\\.)*)\)|(-?\d+\.?\d*)/g)].map((q) => q[1] !== undefined ? q[1] : (+q[2] < -180 ? ' ' : '')).join('') : t[2]; out += s.replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n') + ' '; }
        out += '\n'; } catch (e) {}
      re.lastIndex = en; }
    if (out.replace(/\s/g, '').length < 20) throw new Error('pdf-no-text'); return out;
  }
  throw new Error('unsupported');
}

const SEEN = new Set();
const nameOk = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30);
async function getNums(env) { return (await env.CFG.get('numbers', 'json')) || {}; }
async function getPersonas(env) { return (await env.CFG.get('personas', 'json')) || []; }
function applyNumber(cfg, inst, nums, personas) {
  const c = { ...cfg, instance: inst };
  const n = nums[inst];
  if (n) {
    if (n.enabled === false) c.enabled = false;
    const p = personas.find((x) => x.id === n.personaId);
    if (p) {
      if (p.system) c.system = p.system;
      for (const f of ['voiceMode', 'ttsProvider', 'ttsVoice', 'ttsModel']) if (p[f]) c[f] = p[f];
      c.personaName = p.name;
      c.routerOn = p.routerOn !== false;
      for (const f of GF) if (p[f] !== undefined && p[f] !== '') c[f] = p[f];
    }
    if (n.allowlist) c.allowlist = n.allowlist;
  }
  return c;
}
async function qrFor(env, name) {
  let r = await evo(env, '/instance/connect/' + name);
  if (r.status === 404) {
    const cr = await evo(env, '/instance/create', 'POST', { instanceName: name, integration: 'WHATSAPP-BAILEYS', qrcode: true });
    if (cr.status >= 300) return { msg: 'create ' + cr.status + ' ' + JSON.stringify(cr.data).slice(0, 300) };
    if (cr.data?.qrcode?.base64) return { base64: cr.data.qrcode.base64 };
    r = await evo(env, '/instance/connect/' + name);
  }
  if (r.data?.base64) return { base64: r.data.base64 };
  return { msg: r.data?.instance?.state === 'open' ? 'الرقم مربوط وشغّال ✔' : 'ما جهز الرمز بعد، اضغط مرة تانية بعد 10 ثواني. ' + JSON.stringify(r.data).slice(0, 200) };
}

async function isDup(env, body) {
  const ev0 = String(body.event || '').toLowerCase().replace('_', '.');
  const mid = body?.data?.key?.id;
  if (ev0 !== 'messages.upsert' || !mid) return false;
  const sk = 'seen:' + (body.instance || '') + ':' + mid;
  if (SEEN.has(sk) || (await env.CFG.get(sk))) {
    const dc = +((await env.CFG.get('dupcount')) || 0) + 1;
    await env.CFG.put('dupcount', String(dc));
    await env.CFG.put('lastdup', JSON.stringify({ t: new Date().toISOString(), id: String(mid).slice(0, 10) + '...', inst: body.instance || '' }));
    return true;
  }
  SEEN.add(sk); if (SEEN.size > 500) SEEN.clear();
  await env.CFG.put(sk, '1', { expirationTtl: 3600 });
  return false;
}
async function onHook(req, env) {
  const gcfg = await getCfg(env);
  const body = await req.json().catch(() => ({}));
  const inst = nameOk(body.instance) || gcfg.instance;
  const cfg = applyNumber(gcfg, inst, await getNums(env), await getPersonas(env));
  if (!cfg.enabled) return j({ ok: true, skipped: 'disabled' });
  const ev = String(body.event || '').toLowerCase().replace('_', '.');
  await env.CFG.put('lasthook', JSON.stringify({ t: new Date().toISOString(), event: ev, fromMe: !!body.data?.key?.fromMe, type: body.data?.messageType || '?' }));
  if (ev !== 'messages.upsert') return j({ ok: true });
  const d = body.data || {};
  const k = d.key || {};
  if (k.fromMe) return j({ ok: true });
  const jid = k.remoteJid || '';
  if (jid.endsWith('@g.us') && !cfg.allowGroups) return j({ ok: true });
  if (jid.includes('status@broadcast')) return j({ ok: true });
  const num = jid.split('@')[0];
  if (jid.endsWith('@bot') || ['35709029249210', '9647858125732'].includes(num) || ((await env.CFG.get('ignore', 'json')) || []).includes(num)) return j({ ok: true, skipped: 'self/bot' });
  const al = cfg.allowlist.split(/[\s,]+/).filter(Boolean);
  if (al.length && !al.includes(num)) return j({ ok: true, skipped: 'not allowed' });
  const m = d.message || {};
  let text = m.conversation || m.extendedTextMessage?.text || '';
  let img = null; let wasVoice = false; let fileInfo = null; let fileErr = '';
  await env.CFG.put('lasthook', JSON.stringify({ t: new Date().toISOString(), inst, num: num.slice(0, 4) + '***', type: d.messageType || Object.keys(m)[0] || '?' }));
  try {
    if (m.audioMessage) {
      const md = await getMedia(env, cfg, d);
      const tr = await transcribe(env, cfg, md.b64, md.mime || m.audioMessage.mimetype || 'audio/ogg');
      if (!tr) return j({ ok: true, skipped: 'empty transcript' });
      text = '[رسالة صوتية] ' + tr; wasVoice = true;
    } else if (m.documentMessage || m.documentWithCaptionMessage) {
      const dm = m.documentMessage || m.documentWithCaptionMessage.message.documentMessage;
      const fname = dm.fileName || dm.title || 'file';
      const md = await getMedia(env, cfg, d);
      let ftx = '';
      try { ftx = await extractText(fname, dm.mimetype || md.mime, md.b64.replace(/^data:[^,]*,/, '')); } catch (e) { ftx = ''; fileErr = String(e.message || e); }
      text = (dm.caption || '') || '';
      fileInfo = { name: fname, text: ftx.slice(0, 60000) };
    } else if (m.imageMessage) {
      const md = await getMedia(env, cfg, d);
      img = { b64: md.b64.replace(/^data:[^,]*,/, ''), mime: md.mime || m.imageMessage.mimetype || 'image/jpeg' };
      text = m.imageMessage.caption || '';
    }
  } catch (e) {
    await env.CFG.put('lasterr', String(e).slice(0, 500) + ' @' + new Date().toISOString());
    await evo(env, '/message/sendText/' + cfg.instance, 'POST', { number: num, text: 'ما قدرت أفهم الرسالة، جرّب تبعتها مرة تانية أو اكتبها نص.', delay: cfg.delayMs });
    return j({ ok: true });
  }
  if (!text && !img && !fileInfo) return j({ ok: true, skipped: 'no text' });
  const hkey = inst === gcfg.instance ? num : inst + ':' + num;
  if (await env.CFG.get('pause:' + hkey)) return j({ ok: true, skipped: 'paused (human handoff)' });
  const meta = {};
  if (fileInfo) {
    const say = async (t) => { await evo(env, '/message/sendText/' + cfg.instance, 'POST', { number: num, text: t, delay: cfg.delayMs }); return j({ ok: true, file: false }); };
    if (!toolList(cfg).includes('file')) return say('استلمت الملف، بس قراءة الملفات غير مفعّلة هون. اكتب لي المطلوب نصاً.');
    if (!fileInfo.text.trim()) return say(fileErr === 'pdf-no-text' ? 'ما قدرت أستخرج نص من هالـPDF (ممكن يكون مصوّر). ابعته بصيغة نص أو Word أو انسخ لي المحتوى.' : 'هالنوع من الملفات ما بقدر أقراه حالياً. بقدر أقرأ: نص، CSV، JSON، Word، PDF نصي، Excel.');
    await env.CFG.put('file:' + hkey, JSON.stringify({ name: fileInfo.name, text: fileInfo.text, t: Date.now() }), { expirationTtl: 86400 });
    meta.fileExcerpt = fileInfo.text.slice(0, 5000); meta.fileName = fileInfo.name;
    text = '[ملف: ' + fileInfo.name + '] ' + (text || 'اقرأ الملف ولخّصه');
  }
  const out = await reply(env, cfg, hkey, img ? (text ? '[صورة] ' + text : '[صورة]') : text, img ? { ...img, caption: text } : undefined, meta);
  if (meta.image) {
    await env.CFG.put('lastdec', JSON.stringify({ t: new Date().toISOString(), inst, who: num.slice(0, 4) + '***', in: String(text).slice(0, 80), intent: 'imagegen' }));
    await evo(env, '/message/sendText/' + cfg.instance, 'POST', { number: num, text: out, delay: cfg.delayMs });
    const job = doImage(env, cfg, num, meta.image).catch((e) => env.CFG.put('lasterr', 'doImage ' + String(e).slice(0, 300)));
    if (globalThis.CTX) globalThis.CTX.waitUntil(job); else await job;
    return j({ ok: true, imagegen: true });
  }
  const wantVoice0 = 1;
  const wantVoice = meta.handoff ? false : (meta.voice === false ? false : (meta.voice === true || cfg.voiceMode === 'always' || (cfg.voiceMode === 'onvoice' && wasVoice)));
  await env.CFG.put('lastdec', JSON.stringify({ t: new Date().toISOString(), inst, who: num.slice(0, 4) + '***', in: String(text).slice(0, 80), intent: meta.intent, voiceReq: meta.voice, mode: cfg.voiceMode, wasVoice, wantVoice, outLen: out.length }));
  if (wantVoice && out !== cfg.fallback && out.length <= 700) {
    try {
      const a = await tts(env, cfg, out);
      const sr = await evo(env, '/message/sendWhatsAppAudio/' + cfg.instance, 'POST', { number: num, audio: a.b64, delay: cfg.delayMs, encoding: true });
      if (sr.status < 300) return j({ ok: true, voice: true });
      throw new Error('sendAudio ' + sr.status + ' ' + JSON.stringify(sr.data).slice(0, 200));
    } catch (e) { await env.CFG.put('lasterr', String(e).slice(0, 500) + ' @' + new Date().toISOString()); }
  }
  await evo(env, '/message/sendText/' + cfg.instance, 'POST', { number: num, text: out, delay: cfg.delayMs });
  return j({ ok: true });
}

const CSS = `body{font-family:system-ui,Segoe UI,Tahoma;background:#0f172a;color:#e2e8f0;margin:0}
.w{max-width:760px;margin:0 auto;padding:16px}h1{font-size:20px}.c{background:#1e293b;border-radius:14px;padding:14px;margin:12px 0}
label{display:block;margin:10px 0 4px;color:#94a3b8;font-size:13px}input,textarea,select{width:100%;box-sizing:border-box;background:#0b1220;color:#e2e8f0;border:1px solid #334155;border-radius:10px;padding:10px;font:inherit}
textarea{min-height:130px}button{background:#22c55e;color:#04210f;border:0;border-radius:10px;padding:10px 16px;font-weight:700;margin:8px 6px 0 0;cursor:pointer}button.s{background:#334155;color:#e2e8f0}
.b{display:inline-block;padding:2px 10px;border-radius:99px;background:#334155;font-size:12px}img{max-width:280px;background:#fff;padding:8px;border-radius:10px}pre{white-space:pre-wrap;color:#fbbf24}`;

function page(cfg, state, last, lh) {
  const opt = (v, t) => `<option value="${v}" ${cfg.provider === v ? 'selected' : ''}>${t}</option>`;
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>لوحة بوت واتساب</title><style>${CSS}</style></head><body><div class="w">
<h1>🤖 لوحة تحكم بوت واتساب</h1>
<div class="c"><b>حالة الربط:</b> <span class="b" id="st">${esc(state)}</span>
<div><button onclick="qr()">ربط الرقم / عرض QR</button><button class="s" onclick="refresh()">تحديث الحالة</button><button class="s" onclick="post('/admin/api/logout')">فصل الرقم</button></div>
<div id="qr"></div></div>
<div class="c"><label>البوت</label><select id="enabled"><option value="1" ${cfg.enabled ? 'selected' : ''}>شغّال</option><option value="0" ${cfg.enabled ? '' : 'selected'}>متوقف</option></select>
<label>مزوّد الذكاء الاصطناعي</label><select id="provider">${opt('gemini', 'Gemini')}${opt('groq', 'Groq (Llama)')}${opt('grok', 'Grok (xAI)')}</select>
<label>موديل Gemini</label><input id="mg" value="${esc(cfg.models.gemini)}"><label>موديل Groq</label><input id="mq" value="${esc(cfg.models.groq)}"><label>موديل Grok</label><input id="mx" value="${esc(cfg.models.grok)}">
<label>موديل تفريغ الصوت (الرسائل الصوتية)</label><input id="ms" value="${esc(cfg.models.stt)}">
<label>مزوّد فهم الصور</label><select id="vp"><option value="groq" ${cfg.visionProvider === 'groq' ? 'selected' : ''}>Groq</option><option value="gemini" ${cfg.visionProvider === 'gemini' ? 'selected' : ''}>Gemini</option></select>
<label>موديل فهم الصور</label><input id="mv" value="${esc(cfg.models.vision)}">
<label>الرد بصوت (رسالة صوتية)</label><select id="vm"><option value="off" ${cfg.voiceMode === 'off' ? 'selected' : ''}>مطفي (نص فقط)</option><option value="onvoice" ${cfg.voiceMode === 'onvoice' ? 'selected' : ''}>صوت فقط إذا أرسل المستخدم صوت</option><option value="always" ${cfg.voiceMode === 'always' ? 'selected' : ''}>دائماً صوت</option></select>
<label>مزوّد الصوت</label><select id="tp"><option value="edge" ${cfg.ttsProvider === 'edge' ? 'selected' : ''}>Edge (مجاني)</option><option value="groq" ${cfg.ttsProvider === 'groq' ? 'selected' : ''}>Groq (Orpheus)</option></select>
<label>موديل الصوت (يستخدم مع Groq فقط)</label><input id="tm" value="${esc(cfg.ttsModel)}"><label>اسم الصوت</label><input id="tv" value="${esc(cfg.ttsVoice)}">
<label>تعليمات البوت (الشخصية والمحتوى، عدّلها متى بدك)</label><textarea id="system">${esc(cfg.system)}</textarea>
<label>اسم الـ Instance</label><input id="instance" value="${esc(cfg.instance)}">
<label>أرقام مسموحة (فاضي = الكل، افصل بفاصلة، بدون +)</label><input id="allowlist" value="${esc(cfg.allowlist)}">
<label>تأخير الرد (مللي ثانية)</label><input id="delayMs" type="number" value="${cfg.delayMs}">
<label><input type="checkbox" id="allowGroups" style="width:auto" ${cfg.allowGroups ? 'checked' : ''}> الرد في المجموعات</label>
<button onclick="save()">حفظ</button> <span id="ok"></span></div>
<div class="c"><b>جرّب البوت من هون</b><input id="t" placeholder="اكتب رسالة"><button onclick="test()">إرسال</button><pre id="ans"></pre></div>
<div class="c" id="nums"><b>📱 الأرقام والشخصيات</b><div id="nl">...</div>
<div style="margin-top:10px"><input id="nn" placeholder="اسم الرقم الجديد (إنجليزي، مثال: shop)" style="width:60%"> <button onclick="addNum()">+ إضافة رقم</button></div>
<hr style="border-color:#334155"><b>الشخصيات</b><div id="pl"></div></div>
<div class="c"><b>آخر رسالة واردة:</b><pre>${esc(lh || 'لا يوجد')}</pre></div>
<div class="c"><b>آخر خطأ:</b><pre>${esc(last || 'لا يوجد')}</pre></div></div>
<script>
const $=id=>document.getElementById(id);
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})});return r.json()}
async function save(){const r=await post('/admin/api/save',{enabled:$('enabled').value==='1',provider:$('provider').value,models:{gemini:$('mg').value,groq:$('mq').value,grok:$('mx').value,stt:$('ms').value,vision:$('mv').value},visionProvider:$('vp').value,voiceMode:$('vm').value,ttsProvider:$('tp').value,ttsModel:$('tm').value.trim(),ttsVoice:$('tv').value.trim(),system:$('system').value,instance:$('instance').value.trim(),allowlist:$('allowlist').value,delayMs:+$('delayMs').value,allowGroups:$('allowGroups').checked});$('ok').textContent=r.ok?'✔ انحفظ':'خطأ'}
async function refresh(){const r=await post('/admin/api/status');$('st').textContent=r.state}
async function qr(){$('qr').textContent='...';const r=await post('/admin/api/qr');if(r.base64){$('qr').innerHTML='<p>امسح الرمز من واتساب: الأجهزة المرتبطة</p><img src="'+r.base64+'">'}else{$('qr').innerHTML='<pre>'+(r.msg||'')+'</pre>'}}
async function test(){$('ans').textContent='...';const r=await post('/admin/api/test',{text:$('t').value});$('ans').textContent=r.text||r.error}

let NS=null,CP='';
function opts(list,sel,first){let h=first?'<option value="">'+first+'</option>':'';list.forEach(function(x){h+='<option value="'+x.id+'"'+(x.id===sel?' selected':'')+'>'+x.name+'</option>'});return h}
async function loadNums(){NS=await post('/admin/api/n/list');renderNums()}
function renderNums(){let h='';NS.items.forEach(function(n){const k=n.name;h+='<div class="c" style="background:#0b1220"><b>'+n.label+'</b> <span class="b">'+k+'</span> <span class="b">'+n.state+'</span>'
+'<label>اسم للعرض</label><input id="nl_'+k+'" value="'+n.label.replace(/"/g,'&quot;')+'">'
+'<label>الشخصية</label><select id="np_'+k+'">'+opts(NS.personas,n.personaId,'الافتراضي (إعدادات الصفحة فوق)')+'</select>'
+'<label>الحالة</label><select id="ne_'+k+'"><option value="1"'+(n.enabled?' selected':'')+'>شغّال</option><option value="0"'+(n.enabled?'':' selected')+'>متوقف</option></select>'
+'<label>أرقام مسموحة (فاضي = الكل)</label><input id="na_'+k+'" value="'+n.allowlist+'">'
+'<div><button onclick="saveNum(\\''+k+'\\')">حفظ</button><button class="s" onclick="numQr(\\''+k+'\\')">ربط / QR</button><button class="s" onclick="loadNums()">تحديث</button>'+(n.main?'':'<button class="s" onclick="delNum(\\''+k+'\\')">حذف</button>')+'</div>'
+'<input id="ns_'+k+'" placeholder="جرّب هذا الرقم: اكتب رسالة"><button class="s" onclick="simNum(\\''+k+'\\')">جرّب</button><div id="nq_'+k+'"></div><pre id="nr_'+k+'"></pre></div>'});
$('nl').innerHTML=h;
let p='<label>اختر شخصية للتعديل</label><select id="psel" onchange="CP=this.value;renderNums()"><option value="">+ شخصية جديدة</option>'+opts(NS.personas,CP)+'</select>';
const cur=NS.personas.find(function(x){return x.id===CP})||{id:'',name:'',system:'',voiceMode:'',ttsProvider:'',ttsVoice:'',ttsModel:'',routerOn:true,modelHeavy:'',fallbackModel:'',allowed:'',forbidden:'',banWords:'',style:'',maxChars:0,handoffWords:'',handoffMsg:'',handoffPauseH:0,refuseMsg:'',tools:'',toolGuide:''};
function ea(v){return String(v||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;')}
function so(v,t,c){return '<option value="'+v+'"'+(c===v?' selected':'')+'>'+t+'</option>'}
p+='<label>اسم الشخصية</label><input id="pn" value="'+cur.name.replace(/"/g,'&quot;')+'"><label>التعليمات (الشخصية والأسلوب)</label><textarea id="ps">'+cur.system.replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</textarea>'
+'<label>الرد بصوت (فاضي = حسب إعدادات الصفحة)</label><select id="pv">'+so('','حسب الإعدادات العامة',cur.voiceMode)+so('off','مطفي',cur.voiceMode)+so('onvoice','صوت فقط إذا أرسل المستخدم صوت',cur.voiceMode)+so('always','دائماً صوت',cur.voiceMode)+'</select>'
+'<label>مزوّد الصوت</label><select id="pt">'+so('','حسب الإعدادات العامة',cur.ttsProvider)+so('groq','Groq (Orpheus)',cur.ttsProvider)+so('edge','Edge',cur.ttsProvider)+'</select>'
+'<label>اسم الصوت (فاضي = العام)</label><input id="pvo" value="'+cur.ttsVoice+'"><label>موديل الصوت (فاضي = العام)</label><input id="pm" value="'+cur.ttsModel+'">'
+'<h3>🧭 الموجّه الذكي (Router)</h3><p class="m">يقرأ كل رسالة ويقرر: رد نصي أو صوتي أو فهم صورة، ويحترم الطلب المكتوب مثل «جاوبني بالصوت» حتى لو وضع الصوت «فقط عند إرسال صوت».</p>'
+'<label>تفعيل الموجّه</label><select id="pr">'+so('1','شغّال',cur.routerOn!==false?'1':'0')+so('0','مطفي',cur.routerOn!==false?'1':'0')+'</select>'
+'<label>موديل للأسئلة الصعبة/الطويلة (اختياري، الصيغة مزوّد:موديل مثل groq:openai/gpt-oss-20b، فاضي = الموديل العادي)</label><input id="ph" value="'+ea(cur.modelHeavy)+'">'
+'<h3>🛡️ القواعد والحدود</h3>'
+'<label>المسموح</label><textarea id="pa">'+ea(cur.allowed)+'</textarea>'
+'<label>الممنوع</label><textarea id="pfb">'+ea(cur.forbidden)+'</textarea>'
+'<label>كلمات يُمنع ظهورها في الرد (مفصولة بفاصلة أو سطر)</label><input id="pbw" value="'+ea(cur.banWords)+'">'
+'<label>رسالة الرفض عند ظهور كلمة ممنوعة</label><input id="prm" value="'+ea(cur.refuseMsg)+'">'
+'<label>الأسلوب والطول</label><input id="pst" value="'+ea(cur.style)+'" placeholder="مثال: قصير، ودود، بدون إيموجي">'
+'<label>أقصى طول للرد بالأحرف (0 = بدون حد)</label><input id="pmc" type="number" value="'+(cur.maxChars||0)+'">'
+'<label>متى يتحول لإنسان؟ (وصف بجملة، النموذج يفهمه)</label><input id="phw" value="'+ea(cur.handoffWords)+'" placeholder="مثال: العميل غاضب أو يريد التحدث مع مدير أو عنده شكوى">'
+'<label>رسالة التحويل للعميل</label><input id="phm" value="'+ea(cur.handoffMsg)+'">'
+'<label>إيقاف البوت عن هذا العميل بعد التحويل (ساعات، 0 = لا يوقف)</label><input id="php" type="number" value="'+(cur.handoffPauseH||0)+'">'
+'<label>موديل احتياطي إذا فشل الأساسي (مزوّد:موديل، فاضي = تلقائي)</label><input id="pf" value="'+ea(cur.fallbackModel)+'">'
+'<h3>🧰 الأدوات (يقرر البوت بنفسه متى يستعملها)</h3><p class="m">فعّل الأدوات المسموحة لهذه الشخصية. اللي ما تفعّله ما يستعمله أبداً.</p>'
+Object.keys(NS.toolDefs).map(function(t){return '<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" class="ptool" value="'+t+'"'+((','+(cur.tools||'')+',').indexOf(','+t+',')>=0?' checked':'')+' style="width:auto"> '+NS.toolDefs[t]+' ('+t+')</label>'}).join('')
+'<label>توجيه لاستعمال الأدوات (اختياري، مثال: إذا سأل عن سعر استعمل جدول المنتجات ولا تخمّن)</label><textarea id="ptg" style="min-height:70px">'+ea(cur.toolGuide)+'</textarea>'
+'<div><button onclick="savePers()">حفظ الشخصية</button>'+(CP?'<button class="s" onclick="delPers()">حذف الشخصية</button>':'')+'</div>';
p+='<div class="c" style="background:#0b1220"><h3>🏷️ جدول المنتجات والأسعار</h3><p class="m">سطر لكل منتج، مثال: اسم المنتج | السعر | ملاحظات. يستعمله البوت عبر أداة جدول المنتجات.</p><textarea id="prd" style="min-height:140px">'+ea(NS.products)+'</textarea><button onclick="savePrd()">حفظ الجدول</button></div>';
p+='<div class="c" style="background:#0b1220"><h3>⏰ التذكيرات والمواعيد القادمة</h3><pre>'+(NS.rems.length?NS.rems.map(function(x){return new Date(x.t+10800000).toISOString().slice(0,16).replace('T',' ')+' | '+(x.kind==='appointment'?'موعد':'تذكير')+' | '+x.num+' | '+ea(x.text)}).join('\\n'):'لا يوجد')+'</pre><h4>إشعارات البوت لك</h4><pre>'+(NS.notes.length?NS.notes.slice(0,10).map(function(x){return x.t.slice(0,16)+' | '+x.src+' | '+ea(x.text)}).join('\\n'):'لا يوجد')+'</pre><button class="s" onclick="clrNotes()">مسح الإشعارات</button></div>';
p+='<div class="c" style="background:#0b1220"><h3>🌐 مفتاح قراءة الروابط (اختياري)</h3><p class="m">بدون مفتاح الخدمة تقبل 20 طلب بالدقيقة. مع مفتاح مجاني 500. الحالة: '+(NS.hasJina?'مفتاح محفوظ':'بدون مفتاح')+'. المفتاح لا يظهر بعد الحفظ، وترك الحقل فاضي وضغط حفظ يمسحه.</p><input id="jk" type="password" autocomplete="off" placeholder="jina_..."><button onclick="saveJina()">حفظ</button></div>';
p+='<div class="c" style="background:#0b1220"><h3>🔔 إشعارات التحويل لإنسان</h3><label>رقمك لاستقبال الإشعار (بصيغة دولية بدون +، فاضي = تسجيل في اللوحة فقط)</label><input id="nt" value="'+ea(NS.notify)+'"><button onclick="saveNt()">حفظ</button><h4>آخر طلبات التحويل</h4><pre>'+(NS.handoffs.length?NS.handoffs.slice(0,10).map(function(x){return x.t.slice(0,16)+' | '+x.persona+' | '+x.who+' | '+ea(x.text)}).join('\\n'):'لا يوجد')+'</pre></div>';
p+='<div class="c" style="background:#0b1220"><h3>🔑 تغيير كلمة سر اللوحة</h3><label>كلمة السر الحالية</label><input id="pw0" type="password" autocomplete="off"><label>كلمة السر الجديدة (6 على الأقل)</label><input id="pw1" type="password" autocomplete="off"><label>أعد كتابتها</label><input id="pw2" type="password" autocomplete="off"><button onclick="chgPw()">تغيير</button> <span id="pwm"></span><p>بعد التغيير تنخرج كل الجلسات القديمة. كلمة السر تُخزَّن مشفّرة ولا تظهر أبداً.</p></div>';
$('pl').innerHTML=p}
async function chgPw(){const r=await post('/admin/api/pw/change',{cur:$('pw0').value,n1:$('pw1').value,n2:$('pw2').value});$('pwm').textContent=r.ok?'✔ تغيّرت كلمة السر':r.error;if(r.ok){$('pw0').value=$('pw1').value=$('pw2').value=''}}
async function savePrd(){await post('/admin/api/products/set',{text:$('prd').value});loadNums()}
async function clrNotes(){await post('/admin/api/notes/clear',{});loadNums()}
async function saveJina(){await post('/admin/api/jina/set',{key:$('jk').value});$('jk').value='';loadNums()}
async function saveNt(){await post('/admin/api/notify/set',{number:$('nt').value});loadNums()}
async function saveNum(k){await post('/admin/api/n/set',{name:k,label:$('nl_'+k).value,personaId:$('np_'+k).value,enabled:$('ne_'+k).value==='1',allowlist:$('na_'+k).value});loadNums()}
async function addNum(){const r=await post('/admin/api/n/add',{name:$('nn').value});if(r.error)alert(r.error);else{$('nn').value='';loadNums()}}
async function delNum(k){if(confirm('حذف الرقم '+k+'؟')){await post('/admin/api/n/delete',{name:k});loadNums()}}
async function numQr(k){$('nq_'+k).textContent='...';const r=await post('/admin/api/n/qr',{name:k});$('nq_'+k).innerHTML=r.base64?'<p>امسح الرمز من واتساب: الأجهزة المرتبطة</p><img src="'+r.base64+'">':'<pre>'+(r.msg||'')+'</pre>'}
async function simNum(k){$('nr_'+k).textContent='...';const r=await post('/admin/api/n/sim',{name:k,text:$('ns_'+k).value});$('nr_'+k).textContent=r.error?r.error:('['+r.persona+'] '+r.text+'\\n— النية: '+r.intent+(r.wantVoice?' | سيرد بصوت ('+r.voiceBytes+' بايت)':' | نص')+(r.handoff?' | تحويل لإنسان':'')+(r.blocked?' | رد ممنوع تم استبداله':'')+(r.model?' | موديل: '+r.model:''))}
async function savePers(){const r=await post('/admin/api/p/save',{id:CP,name:$('pn').value,system:$('ps').value,voiceMode:$('pv').value,ttsProvider:$('pt').value,ttsVoice:$('pvo').value.trim(),ttsModel:$('pm').value.trim(),routerOn:$('pr').value==='1',modelHeavy:$('ph').value.trim(),fallbackModel:$('pf').value.trim(),allowed:$('pa').value,forbidden:$('pfb').value,banWords:$('pbw').value,style:$('pst').value,maxChars:+$('pmc').value||0,handoffWords:$('phw').value,handoffMsg:$('phm').value,handoffPauseH:+$('php').value||0,refuseMsg:$('prm').value,tools:Array.from(document.querySelectorAll('.ptool:checked')).map(function(x){return x.value}).join(','),toolGuide:$('ptg').value});CP=r.id||CP;loadNums()}
async function delPers(){if(confirm('حذف الشخصية؟')){await post('/admin/api/p/delete',{id:CP});CP='';loadNums()}}
loadNums();
</script></body></html>`;
}

async function admin(req, env, url) {
  const p = url.pathname;
  if (p === '/admin/login' && req.method === 'POST') {
    const f = await req.formData();
    if (await pwOk(env, f.get('p'))) {
      return new Response(null, { status: 302, headers: { location: '/admin', 'set-cookie': cookieHdr(await sessTok(env)) } });
    }
    return html('<meta charset=utf-8><p>كلمة السر غلط</p><a href=/admin>رجوع</a>');
  }
  if (!(await authed(req, env))) {
    return html(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><style>${CSS}</style><div class=w dir=rtl><div class=c><h1>دخول</h1><form method=post action=/admin/login><input type=password name=p placeholder="كلمة السر"><button>دخول</button></form></div></div>`);
  }
  if (p === '/admin' || p === '/admin/') {
    const cfg = await getCfg(env);
    let state = '?';
    try { const s = await evo(env, '/instance/connectionState/' + cfg.instance); state = s.data?.instance?.state || (s.status === 404 ? 'غير موجود (اضغط ربط)' : 'غير معروف'); } catch (e) { state = 'السيرفر نايم/غير متاح'; }
    const lh = await env.CFG.get('lasthook');
    return html(page(cfg, state, (await env.CFG.get('lasterr')) || '', lh));
  }
  const b = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const cfg = await getCfg(env);
  if (p === '/admin/api/save') {
    const n = { ...cfg, enabled: !!b.enabled, provider: ['gemini', 'groq', 'grok'].includes(b.provider) ? b.provider : cfg.provider, models: { ...cfg.models, ...(b.models || {}) },
      system: String(b.system ?? cfg.system).slice(0, 20000), instance: String(b.instance || cfg.instance).replace(/[^\w-]/g, ''), allowlist: String(b.allowlist || ''), delayMs: Math.min(15000, Math.max(0, +b.delayMs || 0)), allowGroups: !!b.allowGroups, visionProvider: ['groq', 'gemini'].includes(b.visionProvider) ? b.visionProvider : cfg.visionProvider, voiceMode: ['off', 'onvoice', 'always'].includes(b.voiceMode) ? b.voiceMode : cfg.voiceMode, ttsProvider: ['edge', 'groq'].includes(b.ttsProvider) ? b.ttsProvider : cfg.ttsProvider, ttsModel: String(b.ttsModel || cfg.ttsModel), ttsVoice: String(b.ttsVoice || cfg.ttsVoice) };
    await env.CFG.put('config', JSON.stringify(n));
    return j({ ok: true });
  }
  if (p === '/admin/api/status') {
    try { const s = await evo(env, '/instance/connectionState/' + cfg.instance); return j({ state: s.data?.instance?.state || JSON.stringify(s.data).slice(0, 80) }); } catch (e) { return j({ state: 'السيرفر نايم، جرّب بعد دقيقة' }); }
  }
  if (p === '/admin/api/qr') {
    try {
      let r = await evo(env, '/instance/connect/' + cfg.instance);
      if (r.status === 404) {
        const cr = await evo(env, '/instance/create', 'POST', { instanceName: cfg.instance, integration: 'WHATSAPP-BAILEYS', qrcode: true }); if (cr.status >= 300) return j({ msg: 'create ' + cr.status + ' ' + JSON.stringify(cr.data).slice(0, 300) }); if (cr.data?.qrcode?.base64) return j({ base64: cr.data.qrcode.base64 });
        r = await evo(env, '/instance/connect/' + cfg.instance);
      }
      if (r.data?.base64) return j({ base64: r.data.base64 });
      return j({ msg: r.data?.instance?.state === 'open' ? 'الرقم مربوط وشغّال ✔' : 'ما جهز الرمز بعد، اضغط مرة تانية بعد 10 ثواني. ' + JSON.stringify(r.data).slice(0, 200) });
    } catch (e) { return j({ msg: 'السيرفر عم يصحى (حتى دقيقة). جرّب مرة تانية.' }); }
  }
  if (p === '/admin/api/logout') { await evo(env, '/instance/logout/' + cfg.instance, 'DELETE'); return j({ ok: true }); }
  if (p === '/admin/api/n/list') {
    const nums = await getNums(env); const personas = await getPersonas(env);
    const names = [cfg.instance, ...Object.keys(nums).filter((x) => x !== cfg.instance)];
    const items = await Promise.all(names.map(async (name) => {
      let state = '?';
      try { const s = await evo(env, '/instance/connectionState/' + name); state = s.data?.instance?.state || (s.status === 404 ? 'غير مربوط' : 'غير معروف'); } catch (e) { state = 'السيرفر نايم'; }
      const n = nums[name] || {};
      return { name, main: name === cfg.instance, label: n.label || (name === cfg.instance ? 'الرقم الرئيسي' : name), personaId: n.personaId || '', enabled: n.enabled !== false, allowlist: n.allowlist || '', state };
    }));
    return j({ items, personas, notify: ((await env.CFG.get('notify', 'json')) || {}).number || '', handoffs: (await env.CFG.get('handoffs', 'json')) || [], products: (await env.CFG.get('products')) || '', hasJina: !!(await env.CFG.get('jinakey')), rems: await remIdx(env), notes: (await env.CFG.get('ownernotes', 'json')) || [], toolDefs: Object.fromEntries(Object.entries(TOOL_DEFS).map(([k, v]) => [k, v.ar])) });
  }
  if (p === '/admin/api/n/add') {
    const name = nameOk(b.name); if (!name) return j({ error: 'اسم غلط (حروف إنجليزية وأرقام فقط)' });
    const nums = await getNums(env); if (nums[name] || name === cfg.instance) return j({ error: 'الاسم مستخدم' });
    nums[name] = { label: String(b.label || name).slice(0, 60), personaId: String(b.personaId || ''), enabled: true };
    await env.CFG.put('numbers', JSON.stringify(nums)); return j({ ok: true, name });
  }
  if (p === '/admin/api/n/set') {
    const name = nameOk(b.name); const nums = await getNums(env);
    nums[name] = { ...(nums[name] || {}), label: String(b.label || name).slice(0, 60), personaId: String(b.personaId || ''), enabled: b.enabled !== false, allowlist: String(b.allowlist || '') };
    await env.CFG.put('numbers', JSON.stringify(nums)); return j({ ok: true });
  }
  if (p === '/admin/api/n/qr') { const name = nameOk(b.name); if (!name) return j({ msg: 'اسم غلط' }); try { return j(await qrFor(env, name)); } catch (e) { return j({ msg: 'السيرفر عم يصحى (حتى دقيقة). جرّب مرة تانية.' }); } }
  if (p === '/admin/api/n/delete') {
    const name = nameOk(b.name); if (!name || name === cfg.instance) return j({ error: 'ما بينحذف الرقم الرئيسي' });
    try { await evo(env, '/instance/logout/' + name, 'DELETE'); await evo(env, '/instance/delete/' + name, 'DELETE'); } catch (e) {}
    const nums = await getNums(env); delete nums[name]; await env.CFG.put('numbers', JSON.stringify(nums)); return j({ ok: true });
  }
  if (p === '/admin/api/n/sim') {
    const name = nameOk(b.name) || cfg.instance; const nm0 = await getNums(env); if (b.personaId) nm0[name] = { ...(nm0[name] || {}), personaId: String(b.personaId) }; const c = applyNumber(cfg, name, nm0, await getPersonas(env));
    const meta = { sim: true, simDry: true };
    try {
      const text = await reply(env, c, 'sim:' + name + ':' + Date.now(), (b.asVoice ? '[رسالة صوتية] ' : '') + String(b.text || 'مرحبا'), undefined, meta);
      const wasV = !!b.asVoice;
      const wantVoice = meta.handoff ? false : (meta.voice === false ? false : (meta.voice === true || c.voiceMode === 'always' || (c.voiceMode === 'onvoice' && wasV)));
      let vb = 0; if (wantVoice && text.length <= 700) { try { vb = (await tts(env, c, text)).bytes; } catch (e) { vb = 'tts-fail ' + String(e).slice(0, 100); } }
      return j({ tool: meta.tool, persona: c.personaName || 'الافتراضي', text, intent: meta.intent, voiceRequested: meta.voice, wantVoice, voiceBytes: vb, handoff: !!meta.handoff, blocked: !!meta.blocked, model: meta.model || '', fallbackUsed: !!meta.usedFallback, clsMs: meta.clsMs, clsBy: meta.clsBy });
    } catch (e) { return j({ error: String(e).slice(0, 300) }); }
  }
  if (p === '/admin/api/imgtest') {
    const key = await env.CFG.get('imgkey'), base = (await env.CFG.get('imgurl')) || 'https://wabot-metaimg.onrender.com';
    if (!key) return j({ error: 'no imgkey' });
    const t0 = Date.now();
    try {
      const r = await fetch(base + '/image', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: String(b.prompt || '').slice(0, 500) }) });
      if (!r.ok) return j({ ok: false, status: r.status, body: (await r.text()).slice(0, 300), ms: Date.now() - t0 });
      const buf = new Uint8Array(await r.arrayBuffer()); let bin = ''; for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
      return j({ ok: true, bytes: buf.length, ms: Date.now() - t0, b64: b.nob64 ? undefined : btoa(bin) });
    } catch (e) { return j({ ok: false, error: String(e).slice(0, 200), ms: Date.now() - t0 }); }
  }
  if (p === '/admin/api/hooktest') {
    const num = String(b.number || '').replace(/\D/g, ''); if (!num) return j({ error: 'number' });
    const fb = { instance: nameOk(b.instance) || cfg.instance, event: 'messages.upsert', data: { key: { remoteJid: num + '@s.whatsapp.net', fromMe: false, id: String(b.id || 'TEST' + Date.now()) }, messageType: 'conversation', message: { conversation: String(b.text || '') } } };
    if (await isDup(env, fb)) return j({ result: { ok: true, duplicate: true }, dupcount: +((await env.CFG.get('dupcount')) || 0) });
    const r = await onHook(new Request('https://x/hook', { method: 'POST', body: JSON.stringify(fb) }), env); return j({ result: await r.json(), lastdec: await env.CFG.get('lastdec', 'json'), lasterr: await env.CFG.get('lasterr') });
  }
  if (p === '/admin/api/pw/change') {
    const fails = +((await env.CFG.get('pwfail')) || 0);
    if (fails >= 5) return j({ error: 'محاولات كثيرة غلط، انتظر 10 دقائق' });
    if (!(await pwOk(env, b.cur))) { await env.CFG.put('pwfail', String(fails + 1), { expirationTtl: 600 }); return j({ error: 'كلمة السر الحالية غلط' }); }
    const n1 = String(b.n1 || ''), n2 = String(b.n2 || '');
    if (n1 !== n2) return j({ error: 'الكلمتان الجديدتان مو متطابقتين' });
    if (n1.length < 6) return j({ error: 'كلمة السر لازم تكون 6 أحرف أو أرقام على الأقل' });
    if (n1 === String(b.cur)) return j({ error: 'الجديدة نفس الحالية' });
    const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');
    await env.CFG.put('auth', JSON.stringify({ salt, hash: await pbk(n1, salt), t: new Date().toISOString() }));
    await env.CFG.delete('pwfail');
    return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json', 'set-cookie': cookieHdr(await sessTok(env)) } });
  }
  if (p === '/admin/api/owner') {
    const r = await evo(env, '/instance/fetchInstances?instanceName=' + cfg.instance);
    const x = Array.isArray(r.data) ? r.data[0] : r.data; return j({ owner: (x && (x.ownerJid || x.instance?.owner || '')) || '' });
  }
  if (p === '/admin/api/pairget') return j({ code: (await env.CFG.get('pair')) || '' });
  if (p === '/admin/api/dupinfo') {
    let wh = null; try { const r = await evo(env, '/webhook/find/' + cfg.instance); const d = r.data || {}; wh = { status: r.status, enabled: d.enabled, events: d.events, webhookByEvents: d.webhookByEvents, urlHost: d.url ? new URL(d.url).host : null }; } catch (e) { wh = { error: String(e).slice(0, 100) }; }
    return j({ dupcount: +((await env.CFG.get('dupcount')) || 0), lastdup: await env.CFG.get('lastdup', 'json'), webhook: wh });
  }
  if (p === '/admin/api/products/set') { await env.CFG.put('products', String(b.text || '').slice(0, 20000)); return j({ ok: true }); }
  if (p === '/admin/api/rem/delete') { const idx = (await remIdx(env)).filter((r) => r.id !== b.id); await env.CFG.put('remidx', JSON.stringify(idx)); return j({ ok: true }); }
  if (p === '/admin/api/notes/clear') { await env.CFG.put('ownernotes', '[]'); return j({ ok: true }); }
  if (p === '/admin/api/tooltest') {
    const c = { ...cfg, tools: Object.keys(TOOL_DEFS).join(',') };
    const t0 = Date.now(); const r = await runTool(env, c, { name: String(b.name || ''), args: b.args || {} }, { inst: b.inst || 'panel', num: String(b.num || 'panel'), key: 'tooltest', dry: false });
    return j({ ...r, ms: Date.now() - t0 });
  }
  if (p === '/admin/api/filetest') {
    try { const tx = await extractText(String(b.name || ''), String(b.mime || ''), String(b.b64 || '')); return j({ ok: true, chars: tx.length, preview: tx.slice(0, 400) }); } catch (e) { return j({ ok: false, error: String(e.message || e) }); }
  }
  if (p === '/admin/api/jina/set') { const k = String(b.key || '').trim().slice(0, 200); if (k) await env.CFG.put('jinakey', k); else await env.CFG.delete('jinakey'); return j({ ok: true, hasKey: !!k }); }
  if (p === '/admin/api/notify/set') { await env.CFG.put('notify', JSON.stringify({ number: String(b.number || '').replace(/[^\d]/g, '').slice(0, 20) })); return j({ ok: true }); }
  if (p === '/admin/api/handoffs/clear') { await env.CFG.put('handoffs', '[]'); return j({ ok: true }); }
  if (p === '/admin/api/p/save') {
    const personas = await getPersonas(env); const id = String(b.id || '').replace(/[^\w-]/g, '') || ('p' + Date.now().toString(36));
    const rec = { id, name: String(b.name || 'شخصية').slice(0, 60), system: String(b.system || '').slice(0, 20000), voiceMode: ['', 'off', 'onvoice', 'always'].includes(b.voiceMode) ? b.voiceMode : '', ttsProvider: ['', 'edge', 'groq'].includes(b.ttsProvider) ? b.ttsProvider : '', ttsVoice: String(b.ttsVoice || '').slice(0, 80), ttsModel: String(b.ttsModel || '').slice(0, 120) };
    const S = (v, n) => String(v || '').slice(0, n);
    Object.assign(rec, { routerOn: b.routerOn !== false, modelHeavy: S(b.modelHeavy, 80), fallbackModel: S(b.fallbackModel, 80), allowed: S(b.allowed, 3000), forbidden: S(b.forbidden, 3000), banWords: S(b.banWords, 1000), style: S(b.style, 1000), maxChars: Math.max(0, Math.min(4000, +b.maxChars || 0)), handoffWords: S(b.handoffWords, 1000), handoffMsg: S(b.handoffMsg, 500), handoffPauseH: Math.max(0, Math.min(72, +b.handoffPauseH || 0)), refuseMsg: S(b.refuseMsg, 300), tools: String(b.tools || '').split(/[\s,]+/).filter((t) => TOOL_DEFS[t]).join(','), toolGuide: S(b.toolGuide, 1000) });
    const i = personas.findIndex((x) => x.id === id); if (i >= 0) personas[i] = rec; else personas.push(rec);
    await env.CFG.put('personas', JSON.stringify(personas)); return j({ ok: true, id });
  }
  if (p === '/admin/api/p/delete') {
    const id = String(b.id || ''); const personas = (await getPersonas(env)).filter((x) => x.id !== id);
    await env.CFG.put('personas', JSON.stringify(personas));
    const nums = await getNums(env); for (const k of Object.keys(nums)) if (nums[k].personaId === id) nums[k].personaId = '';
    await env.CFG.put('numbers', JSON.stringify(nums)); return j({ ok: true });
  }
  if (p === '/admin/api/testtts') {
    try {
      const a = await tts(env, { ...cfg, ttsProvider: b.provider || cfg.ttsProvider, ttsVoice: b.voice || cfg.ttsVoice, ttsModel: b.model || cfg.ttsModel }, String(b.text || 'مرحبا'));
      let back = '';
      try { back = await transcribe(env, cfg, a.b64, a.mime || 'audio/wav'); } catch (e) { back = 'stt-fail ' + String(e).slice(0, 120); }
      return j({ bytes: a.bytes, chunks: a.chunks, roundtrip: back });
    } catch (e) { return j({ error: String(e).slice(0, 500) }); }
  }
  if (p === '/admin/api/testmedia') {
    try {
      const f = await fetch(String(b.url), { headers: { 'user-agent': 'Mozilla/5.0 wabot-test' } });
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      const b64 = btoa(bin);
      const mime = b.mime || f.headers.get('content-type') || '';
      if (b.kind === 'audio') return j({ size: buf.length, text: await transcribe(env, cfg, b64, mime) });
      const hist = [{ role: 'user', content: '[صورة]' }];
      return j({ size: buf.length, text: await askVision(env, cfg, hist, { b64, mime }, String(b.caption || '')) });
    } catch (e) { return j({ error: String(e).slice(0, 500) }); }
  }
  if (p === '/admin/api/test') {
    try { return j({ text: await reply(env, cfg, 'panel-test', String(b.text || 'مرحبا')) }); } catch (e) { return j({ error: String(e) }); }
  }
  return j({ error: 'not found' }, 404);
}

export default {
  async fetch(req, env, ctx) {
    globalThis.CTX = ctx;
    const url = new URL(req.url);
    if (url.pathname === '/hook/' + env.WEBHOOK_KEY && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      if (await isDup(env, body)) return j({ ok: true, duplicate: true });
      return onHook(new Request(req.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env);
    }
    if (url.pathname.startsWith('/admin')) return admin(req, env, url);
    if (url.pathname === '/') return new Response('ok');
    return new Response('not found', { status: 404 });
  },
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(fireReminders(env).catch(() => {}));
    if (new Date(ev.scheduledTime).getUTCMinutes() % 10 < 2) { try { await fetch(env.EVO_URL, { method: 'GET' }); } catch (e) {} }
  }
};
