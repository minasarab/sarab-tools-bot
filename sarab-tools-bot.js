'use strict';
/* =====================================================================
   SARAB Tools — بوت الأدوات
   بوت تيليجرام للأدوات اليومية — ملف واحد، بدون أي مكتبات خارجية.
   ===================================================================== */

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { spawn } = require('child_process');
const { once } = require('events');

const BOT_VERSION = '1.0.0';
const API_BASE = String(process.env.TG_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const TG_TOKEN = String(process.env.TG_TOKEN || process.env.BOT_TOKEN || process.env.TOKEN || '').trim();
const TZ = 'Africa/Cairo';
const MAX_DL_MB = 45;

function bootFail(lines) {
  console.log('\n' + lines.join('\n') + '\n');
  process.exit(1);
}

if (!TG_TOKEN) {
  bootFail([
    '❌ البوت مش قادر يشتغل: مفيش توكن (TG_TOKEN).',
    'لازم تحدد التوكن في متغير البيئة TG_TOKEN قبل التشغيل.',
    'مثال: TG_TOKEN=123456789:AA... node sarab-tools-bot.js'
  ]);
}
if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(TG_TOKEN)) {
  bootFail([
    '❌ التوكن اللي في TG_TOKEN شكله غلط.',
    'التوكن بيجي من BotFather على شكل: 123456789:AAxxxxxxxxxxxxxxxxxxxx',
    'هات التوكن الصح من BotFather وحطه في TG_TOKEN وجرب تاني.'
  ]);
}

/* ---------------------------------------------------------------- paths */
let DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'sarab-tools-data'));
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.accessSync(DATA_DIR, fs.constants.W_OK);
} catch (e) {
  DATA_DIR = path.join(os.tmpdir(), 'sarab-tools-data');
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e2) { /* ignore */ }
}
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const BIN_DIR = path.join(DATA_DIR, 'bin');
try { fs.mkdirSync(TMP_DIR, { recursive: true }); } catch (e) { /* ignore */ }
try { fs.mkdirSync(BIN_DIR, { recursive: true }); } catch (e) { /* ignore */ }

const STATE_FILE = path.join(DATA_DIR, 'state.json');

/* ---------------------------------------------------------------- state */
function blankState() {
  return {
    ownerId: 0,
    ownerClaimAsked: false,
    users: {},
    actions: [],
    errors: [],
    feed: false,
    forceSub: true,
    summary: { day: '', actions: 0, users: 0, tools: {}, errors: 0 },
    lastSummaryDay: '',
    startedAt: Date.now(),
    totalActions: 0,
    ffmpegPath: ''
  };
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const s = JSON.parse(raw);
    const base = blankState();
    for (const k of Object.keys(base)) if (!(k in s)) s[k] = base[k];
    if (!s.users || typeof s.users !== 'object') s.users = {};
    if (!Array.isArray(s.actions)) s.actions = [];
    if (!Array.isArray(s.errors)) s.errors = [];
    if (!s.summary || typeof s.summary !== 'object') s.summary = base.summary;
    return s;
  } catch (e) {
    return blankState();
  }
}

const state = loadState();

let saveTimer = null;
function flushState() {
  try {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    console.log('[state] save failed: ' + e.message);
  }
}
function saveState() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flushState(); }, 1000);
  if (saveTimer.unref) saveTimer.unref();
}

/* ---------------------------------------------------------------- utils */
const AR_DIGITS = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9', '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };

function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function randHex(n) { return crypto.randomBytes(n).toString('hex'); }

function dayKey(d) {
  const dt = d || new Date();
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(dt);
  } catch (e) {
    return dt.toISOString().slice(0, 10);
  }
}
function clockParts(d) {
  const dt = d || new Date();
  try {
    const s = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(dt);
    return { hhmm: s, hour: parseInt(s.slice(0, 2), 10), minute: parseInt(s.slice(3, 5), 10) };
  } catch (e) {
    return { hhmm: dt.toISOString().slice(11, 16), hour: dt.getUTCHours(), minute: dt.getUTCMinutes() };
  }
}
function stamp(d) {
  const dt = d ? new Date(d) : new Date();
  return dayKey(dt) + ' ' + clockParts(dt).hhmm;
}
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' بايت';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' كيلو';
  return (n / (1024 * 1024)).toFixed(2) + ' ميجا';
}
function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + ' ث';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' د ' + (s % 60) + ' ث';
  return Math.floor(m / 60) + ' س ' + (m % 60) + ' د';
}
function safeName(s, fallback) {
  let out = String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').replace(/^\.+/, '').trim();
  if (out.length > 80) out = out.slice(0, 80);
  return out || (fallback || 'file');
}
function tmpPath(ext) {
  return path.join(TMP_DIR, 'f' + Date.now().toString(36) + randHex(4) + (ext || ''));
}
function rmQuiet(p) { try { if (p) fs.unlinkSync(p); } catch (e) { /* ignore */ } }
function statSize(p) { try { return fs.statSync(p).size; } catch (e) { return 0; } }
function mkTmpDir() {
  const d = path.join(TMP_DIR, 'd' + Date.now().toString(36) + randHex(3));
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function rmDirQuiet(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ } }

/* ------------------------------------------------------------- sessions */
const sessions = new Map();

function getSession(userId) {
  let s = sessions.get(userId);
  if (!s) { s = { tool: '', step: '', data: {}, ts: Date.now() }; sessions.set(userId, s); }
  s.ts = Date.now();
  return s;
}
function clearSession(userId) { sessions.delete(userId); }

// كل مستخدم له طابور لوحده، عشان عملية تقيلة لمستخدم متعطلش الباقي
const userQueues = new Map();
function enqueueUser(userId, fn) {
  const prev = userQueues.get(userId) || Promise.resolve();
  const next = prev.then(fn).catch(err => {
    console.log('[queue] ' + (err && err.stack ? err.stack : err));
  });
  userQueues.set(userId, next);
  next.then(() => { if (userQueues.get(userId) === next) userQueues.delete(userId); });
  return next;
}
/* ============================================================
   طبقة تليجرام: النداءات، الإرسال، التحميل
   ============================================================ */

function api(method, params) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(params || {}), 'utf8');
    const url = new URL(API_BASE + '/bot' + TG_TOKEN + '/' + method);
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.request({
      method: 'POST',
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      headers: { 'content-type': 'application/json', 'content-length': body.length }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        let j = null;
        try { j = JSON.parse(txt); } catch (e) { /* ignore */ }
        if (!j) return reject(new Error('رد غير مفهوم من تليجرام: ' + txt.slice(0, 160)));
        if (!j.ok) {
          const err = new Error(j.description || 'Telegram error');
          err.code = j.error_code;
          err.retryAfter = j.parameters && j.parameters.retry_after;
          return reject(err);
        }
        resolve(j.result);
      });
    });
    req.on('error', reject);
    req.setTimeout(180000, () => { req.destroy(new Error('اتصال تليجرام اتأخر')); });
    req.end(body);
  });
}

async function apiRetry(method, params, tries) {
  const n = tries || 3;
  let lastErr = null;
  for (let i = 0; i < n; i++) {
    try {
      return await api(method, params);
    } catch (e) {
      lastErr = e;
      if (e.code === 429 && e.retryAfter) { await sleep((e.retryAfter + 1) * 1000); continue; }
      if (e.code === 400 || e.code === 403 || e.code === 401) throw e;
      await sleep(700 * (i + 1));
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------ keyboards */
function kb(rows) {
  if (!rows || !rows.length) return { inline_keyboard: [] };
  return {
    inline_keyboard: rows.map(row => row.map(b => {
      if (b.url) return { text: b.t, url: b.url };
      return { text: b.t, callback_data: String(b.d || 'noop').slice(0, 64) };
    }))
  };
}

/* ------------------------------------------------------------- sending */
function splitText(text, max) {
  const lim = max || 3800;
  if (text.length <= lim) return [text];
  const out = [];
  let rest = text;
  while (rest.length > lim) {
    let cut = rest.lastIndexOf('\n', lim);
    if (cut < lim * 0.5) cut = lim;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.length) out.push(rest);
  return out;
}

async function sendText(chatId, text, keyboard, extra) {
  const parts = splitText(String(text == null ? '' : text));
  let last = null;
  for (let i = 0; i < parts.length; i++) {
    const params = {
      chat_id: chatId,
      text: parts[i],
      parse_mode: 'HTML',
      disable_web_page_preview: true
    };
    if (i === parts.length - 1 && keyboard) params.reply_markup = keyboard;
    if (extra && extra.reply_to && i === 0) params.reply_to_message_id = extra.reply_to;
    try {
      last = await apiRetry('sendMessage', params);
    } catch (e) {
      // لو الـ HTML فيه حاجة غلط، نبعت نص عادي
      if (e.code === 400) {
        delete params.parse_mode;
        params.text = parts[i].replace(/<[^>]+>/g, '');
        last = await apiRetry('sendMessage', params);
      } else throw e;
    }
  }
  return last;
}

async function editText(chatId, msgId, text, keyboard) {
  const params = {
    chat_id: chatId,
    message_id: msgId,
    text: String(text == null ? '' : text).slice(0, 4000),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (keyboard) params.reply_markup = keyboard;
  try {
    return await apiRetry('editMessageText', params);
  } catch (e) {
    if (e.code === 400 && /not modified/i.test(e.message || '')) return null;
    if (e.code === 400) {
      delete params.parse_mode;
      params.text = params.text.replace(/<[^>]+>/g, '');
      try { return await apiRetry('editMessageText', params); } catch (e2) { return null; }
    }
    return null;
  }
}

async function answerCb(id, text) {
  try { await api('answerCallbackQuery', { callback_query_id: id, text: text || undefined }); } catch (e) { /* ignore */ }
}
async function chatAction(chatId, action) {
  try { await api('sendChatAction', { chat_id: chatId, action: action || 'typing' }); } catch (e) { /* ignore */ }
}

/* ------------------------------------------------- multipart (streamed) */
async function sendMultipart(method, fields, files) {
  const boundary = '----Sarab' + crypto.randomBytes(10).toString('hex');
  const chunks = [];
  for (const k of Object.keys(fields || {})) {
    const v = fields[k];
    if (v === undefined || v === null) continue;
    const val = typeof v === 'string' ? v : JSON.stringify(v);
    chunks.push({ head: Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + val + '\r\n', 'utf8') });
  }
  for (const f of files) {
    const name = String(f.filename || 'file').replace(/"/g, '_');
    chunks.push({
      head: Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + f.name + '"; filename="' + name + '"\r\nContent-Type: ' + (f.contentType || 'application/octet-stream') + '\r\n\r\n', 'utf8'),
      file: f.path
    });
  }
  const tail = Buffer.from('--' + boundary + '--\r\n', 'utf8');
  let total = tail.length;
  for (const c of chunks) total += c.head.length + (c.file ? statSize(c.file) + 2 : 0);

  const url = new URL(API_BASE + '/bot' + TG_TOKEN + '/' + method);
  const lib = url.protocol === 'http:' ? http : https;
  const req = lib.request({
    method: 'POST',
    hostname: url.hostname,
    port: url.port || undefined,
    path: url.pathname + url.search,
    headers: { 'content-type': 'multipart/form-data; boundary=' + boundary, 'content-length': total }
  });
  const response = new Promise((resolve, reject) => {
    req.on('response', res => {
      const bufs = [];
      res.on('data', c => bufs.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(bufs).toString('utf8');
        let j = null;
        try { j = JSON.parse(txt); } catch (e) { /* ignore */ }
        if (!j) return reject(new Error('رد غير مفهوم من تليجرام: ' + txt.slice(0, 160)));
        if (!j.ok) {
          const err = new Error(j.description || 'Telegram error');
          err.code = j.error_code;
          return reject(err);
        }
        resolve(j.result);
      });
    });
    req.on('error', reject);
  });
  req.setTimeout(300000, () => { req.destroy(new Error('رفع الملف لتليجرام اتأخر')); });

  try {
    for (const c of chunks) {
      if (!req.write(c.head)) await once(req, 'drain');
      if (c.file) {
        const rs = fs.createReadStream(c.file, { highWaterMark: 256 * 1024 });
        for await (const piece of rs) {
          if (!req.write(piece)) await once(req, 'drain');
        }
        if (!req.write(Buffer.from('\r\n'))) await once(req, 'drain');
      }
    }
    req.end(tail);
  } catch (e) {
    try { req.destroy(); } catch (e2) { /* ignore */ }
    throw e;
  }
  return response;
}

async function sendFile(kind, chatId, filePath, opts) {
  const o = opts || {};
  const fname = o.filename || path.basename(filePath);
  const map = {
    document: { method: 'sendDocument', field: 'document', ctype: 'application/octet-stream' },
    photo: { method: 'sendPhoto', field: 'photo', ctype: 'image/jpeg' },
    sticker: { method: 'sendSticker', field: 'sticker', ctype: 'image/webp' },
    audio: { method: 'sendAudio', field: 'audio', ctype: 'audio/mpeg' },
    video: { method: 'sendVideo', field: 'video', ctype: 'video/mp4' }
  };
  const cfg = map[kind] || map.document;
  const fields = { chat_id: chatId };
  if (o.caption) { fields.caption = String(o.caption).slice(0, 1000); fields.parse_mode = 'HTML'; }
  if (o.title) fields.title = String(o.title).slice(0, 60);
  if (o.reply_markup) fields.reply_markup = o.reply_markup;
  return sendMultipart(cfg.method, fields, [{ name: cfg.field, filename: fname, path: filePath, contentType: o.contentType || cfg.ctype }]);
}

/* ------------------------------------------------------------ download */
function getRaw(urlStr, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.get({ hostname: url.hostname, port: url.port || undefined, path: url.pathname + url.search }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(getRaw(new URL(res.headers.location, urlStr).toString(), destPath, maxBytes));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('تحميل الملف فشل (كود ' + res.statusCode + ')')); }
      const ws = fs.createWriteStream(destPath);
      let got = 0;
      res.on('data', c => {
        got += c.length;
        if (maxBytes && got > maxBytes) {
          req.destroy();
          ws.destroy();
          rmQuiet(destPath);
          return reject(new Error('الملف أكبر من المسموح (' + Math.round(maxBytes / 1048576) + ' ميجا)'));
        }
        ws.write(c);
      });
      res.on('end', () => ws.end(() => resolve({ path: destPath, size: got })));
      res.on('error', e => { ws.destroy(); reject(e); });
    });
    req.on('error', reject);
    req.setTimeout(240000, () => req.destroy(new Error('تحميل الملف اتأخر')));
  });
}

async function downloadTgFile(fileId, ext) {
  const f = await apiRetry('getFile', { file_id: fileId });
  if (!f || !f.file_path) throw new Error('مش قادر أوصل للملف من تليجرام');
  if (f.file_size && f.file_size > MAX_DL_MB * 1048576) {
    throw new Error('الملف كبير أوي — أقصى حجم ' + MAX_DL_MB + ' ميجا');
  }
  const dest = tmpPath(ext || path.extname(f.file_path || '') || '');
  const url = API_BASE.replace('/bot', '') + '/file/bot' + TG_TOKEN + '/' + f.file_path;
  const r = await getRaw(url, dest, MAX_DL_MB * 1048576);
  return r;
}
/* ============================================================
   أدوات الملفات: CRC، ZIP، PNG، JPEG info، PDF — كلها بجافاسكريبت صافي
   ============================================================ */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf, prev) {
  let c = ((prev === undefined ? 0 : prev) ^ -1);
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ -1) >>> 0;
}

/* --------------------------------------------------------------- ZIP */
function dosDateTime(d) {
  const dt = d || new Date();
  const year = Math.max(1980, dt.getFullYear());
  const date = ((year - 1980) << 9) | ((dt.getMonth() + 1) << 5) | dt.getDate();
  const time = (dt.getHours() << 11) | (dt.getMinutes() << 5) | Math.floor(dt.getSeconds() / 2);
  return { date, time };
}

const STORE_EXT = /\.(jpe?g|png|gif|webp|mp4|m4a|mp3|aac|ogg|zip|gz|rar|7z|pdf|docx|xlsx|pptx|apk|webm|mov)$/i;

function zipCreate(files, outPath) {
  // files: [{name, path}]  → يكتب ملف zip على الديسك
  const fd = fs.openSync(outPath, 'w');
  const central = [];
  let offset = 0;
  const { date, time } = dosDateTime(new Date());
  try {
    for (const f of files) {
      const data = fs.readFileSync(f.path);
      const nameBuf = Buffer.from(f.name, 'utf8');
      const crc = crc32(data);
      let method = 8;
      let body = null;
      if (STORE_EXT.test(f.name) || data.length < 200) {
        method = 0;
        body = data;
      } else {
        body = zlib.deflateRawSync(data, { level: 6 });
        if (body.length >= data.length) { method = 0; body = data; }
      }
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(0x0800, 6); // UTF-8 names
      lh.writeUInt16LE(method, 8);
      lh.writeUInt16LE(time, 10);
      lh.writeUInt16LE(date, 12);
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(body.length, 18);
      lh.writeUInt32LE(data.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);
      lh.writeUInt16LE(0, 28);
      fs.writeSync(fd, lh);
      fs.writeSync(fd, nameBuf);
      fs.writeSync(fd, body);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);
      ch.writeUInt16LE(20, 4);
      ch.writeUInt16LE(20, 6);
      ch.writeUInt16LE(0x0800, 8);
      ch.writeUInt16LE(method, 10);
      ch.writeUInt16LE(time, 12);
      ch.writeUInt16LE(date, 14);
      ch.writeUInt32LE(crc, 16);
      ch.writeUInt32LE(body.length, 20);
      ch.writeUInt32LE(data.length, 24);
      ch.writeUInt16LE(nameBuf.length, 28);
      ch.writeUInt16LE(0, 30);
      ch.writeUInt16LE(0, 32);
      ch.writeUInt16LE(0, 34);
      ch.writeUInt16LE(0, 36);
      ch.writeUInt32LE(0, 38);
      ch.writeUInt32LE(offset, 42);
      central.push({ ch, nameBuf });
      offset += 30 + nameBuf.length + body.length;
    }
    const cdStart = offset;
    let cdSize = 0;
    for (const c of central) {
      fs.writeSync(fd, c.ch);
      fs.writeSync(fd, c.nameBuf);
      cdSize += 46 + c.nameBuf.length;
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    eocd.writeUInt16LE(0, 20);
    fs.writeSync(fd, eocd);
  } finally {
    fs.closeSync(fd);
  }
  return { size: statSize(outPath), count: files.length };
}

function zipRead(buf, limits) {
  const lim = limits || {};
  const maxTotal = lim.maxTotal || 220 * 1024 * 1024;
  const maxCount = lim.maxCount || 300;
  let eocd = -1;
  const scanFrom = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= scanFrom; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('الملف مش ZIP صالح');
  let count = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  // zip64
  if (cdOffset === 0xFFFFFFFF || count === 0xFFFF) {
    for (let i = eocd - 20; i >= 0; i--) {
      if (buf.readUInt32LE(i) === 0x06064b50) {
        count = Number(buf.readBigUInt64LE(i + 32));
        cdOffset = Number(buf.readBigUInt64LE(i + 48));
        break;
      }
    }
  }
  if (count > maxCount) throw new Error('عدد الملفات جوه الضغط كبير أوي (' + count + ')');
  const out = [];
  let p = cdOffset;
  let total = 0;
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('الضغط فيه بيانات تالفة');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    let csize = buf.readUInt32LE(p + 20);
    let usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (usize === 0xFFFFFFFF || csize === 0xFFFFFFFF || localOff === 0xFFFFFFFF) {
      const ex = buf.slice(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      let q = 0;
      while (q + 4 <= ex.length) {
        const id = ex.readUInt16LE(q);
        const len = ex.readUInt16LE(q + 2);
        if (id === 0x0001) {
          let r = q + 4;
          if (usize === 0xFFFFFFFF) { usize = Number(ex.readBigUInt64LE(r)); r += 8; }
          if (csize === 0xFFFFFFFF) { csize = Number(ex.readBigUInt64LE(r)); r += 8; }
          if (localOff === 0xFFFFFFFF) { localOff = Number(ex.readBigUInt64LE(r)); r += 8; }
        }
        q += 4 + len;
      }
    }
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (flags & 0x0001) throw new Error('الملف مشفر بكلمة سر — فك التشفير مش مدعوم');
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('الضغط فيه بيانات تالفة');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    total += usize;
    if (total > maxTotal) throw new Error('المحتوى المضغوط كبير أوي بعد الفك');
    const raw = buf.slice(start, start + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error('طريقة ضغط مش مدعومة (' + method + ')');
    out.push({ name, data, size: data.length });
  }
  return out;
}

/* --------------------------------------------------------------- PNG */
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function pngEncode(width, height, channels, data) {
  // channels: 1 = رمادي، 3 = RGB، 4 = RGBA
  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  const rowBytes = width * channels;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (rowBytes + 1)] = 0;
    data.copy(raw, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterRows(raw, width, height, bpp, rowBytes) {
  const out = Buffer.alloc(rowBytes * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[pos++];
    const rowStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const cur = raw[pos + x];
      const a = x >= bpp ? out[rowStart + x - bpp] : 0;
      const b = y > 0 ? out[prevStart + x] : 0;
      const c = (x >= bpp && y > 0) ? out[prevStart + x - bpp] : 0;
      let v;
      switch (ft) {
        case 0: v = cur; break;
        case 1: v = cur + a; break;
        case 2: v = cur + b; break;
        case 3: v = cur + ((a + b) >> 1); break;
        case 4: v = cur + paeth(a, b, c); break;
        default: throw new Error('صورة PNG فيها بيانات مش مفهومة');
      }
      out[rowStart + x] = v & 0xFF;
    }
    pos += rowBytes;
  }
  return out;
}

function pngDecode(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504E47) throw new Error('الملف مش صورة PNG صالحة');
  let p = 8;
  let width = 0, height = 0, bitDepth = 8, colorType = 0, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.slice(p + 4, p + 8).toString('ascii');
    const data = buf.slice(p + 8, p + 8 + len);
    p += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('صورة PNG تالفة');
  if (interlace) throw new Error('صور PNG المتشابكة (interlaced) مش مدعومة، جرب صورة تانية');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const chanPerPixel = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!chanPerPixel) throw new Error('نوع PNG مش مدعوم');
  const bitsPerPixel = chanPerPixel * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const rowBytes = Math.ceil(bitsPerPixel * width / 8);
  const px = unfilterRows(raw, width, height, bpp, rowBytes);

  // نحوّل دايماً لـ 8-bit RGB أو RGBA
  let outChannels = (colorType === 6 || (colorType === 3 && trns) || (colorType === 0 && trns) || (colorType === 2 && trns)) ? 4 : 3;
  if (colorType === 0 && !trns) outChannels = 1;
  const out = Buffer.alloc(width * height * outChannels);

  function sample(x, y, idx) {
    if (bitDepth === 8) return px[y * rowBytes + x * chanPerPixel + idx];
    if (bitDepth === 16) return px[y * rowBytes + (x * chanPerPixel + idx) * 2];
    const bitsPerSample = bitDepth;
    const bitPos = (x * chanPerPixel + idx) * bitsPerSample;
    const byte = px[y * rowBytes + (bitPos >> 3)];
    const shift = 8 - bitsPerSample - (bitPos & 7);
    const mask = (1 << bitsPerSample) - 1;
    const v = (byte >> shift) & mask;
    return Math.round(v * 255 / mask);
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * outChannels;
      if (colorType === 0) {
        const g = sample(x, y, 0);
        out[o] = g;
        if (outChannels === 1) continue;
        out[o + 1] = g; out[o + 2] = g;
        out[o + 3] = trns && trns.length >= 2 ? (g === trns[0] ? 0 : 255) : 255;
      } else if (colorType === 2) {
        out[o] = sample(x, y, 0); out[o + 1] = sample(x, y, 1); out[o + 2] = sample(x, y, 2);
        if (outChannels === 4) out[o + 3] = 255;
      } else if (colorType === 3) {
        let idx;
        if (bitDepth === 8) idx = px[y * rowBytes + x];
        else {
          const bitPos = x * bitDepth;
          const byte = px[y * rowBytes + (bitPos >> 3)];
          const shift = 8 - bitDepth - (bitPos & 7);
          idx = (byte >> shift) & ((1 << bitDepth) - 1);
        }
        out[o] = palette[idx * 3]; out[o + 1] = palette[idx * 3 + 1]; out[o + 2] = palette[idx * 3 + 2];
        if (outChannels === 4) out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 4) {
        const g = sample(x, y, 0);
        out[o] = g; out[o + 1] = g; out[o + 2] = g;
        if (outChannels === 4) out[o + 3] = sample(x, y, 1);
      } else {
        out[o] = sample(x, y, 0); out[o + 1] = sample(x, y, 1); out[o + 2] = sample(x, y, 2); out[o + 3] = sample(x, y, 3);
      }
    }
  }
  return { width, height, channels: outChannels, data: out };
}

/* -------------------------------------------------------------- JPEG */
function jpegInfo(buf) {
  if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) throw new Error('الملف مش صورة JPG صالحة');
  let p = 2;
  let width = 0, height = 0, components = 3;
  let orientation = 1;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xFF) { p++; continue; }
    const marker = buf[p + 1];
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { p += 2; continue; }
    if (marker === 0xD9 || marker === 0xDA) break;
    const len = buf.readUInt16BE(p + 2);
    const seg = buf.slice(p + 4, p + 2 + len);
    if (marker === 0xE1 && seg.length > 14 && seg.slice(0, 4).toString('binary') === 'Exif') {
      try { orientation = exifOrientation(seg.slice(6)) || 1; } catch (e) { /* ignore */ }
    }
    if ((marker >= 0xC0 && marker <= 0xCF) && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      height = seg.readUInt16BE(1);
      width = seg.readUInt16BE(3);
      components = seg[5];
    }
    p += 2 + len;
  }
  if (!width || !height) throw new Error('مقدرتش أقرا مقاس الصورة');
  return { width, height, components, orientation };
}

function exifOrientation(tiff) {
  if (tiff.length < 8) return 1;
  const le = tiff.slice(0, 2).toString('binary') === 'II';
  const u16 = (o) => le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o);
  const u32 = (o) => le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o);
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return 1;
  const n = u16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > tiff.length) break;
    if (u16(e) === 0x0112) return u16(e + 8);
  }
  return 1;
}

/* --------------------------------------------------------------- PDF */
function pdfBuild(pages) {
  // pages: [{width, height, kind:'jpeg'|'rgb', buf, channels, rotate}]
  const A4W = 595.28, A4H = 841.89, M = 18;
  const objs = [];
  const add = (b) => { objs.push(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1')); return objs.length; };

  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('PLACEHOLDER_PAGES');
  const pageNums = [];

  for (const pg of pages) {
    const rot = pg.rotate || 0;
    // الصورة بترسم بمقاسها الطبيعي، و /Rotate بيلف الصفحة كلها للعرض الصح
    const maxW = A4W - M * 2, maxH = A4H - M * 2;
    const scale = Math.min(maxW / pg.width, maxH / pg.height);
    const w = pg.width * scale, h = pg.height * scale;
    const x = (A4W - w) / 2, y = (A4H - h) / 2;

    let imgNum, smaskNum = 0;
    if (pg.kind === 'jpeg') {
      const cs = pg.channels === 1 ? '/DeviceGray' : pg.channels === 4 ? '/DeviceCMYK' : '/DeviceRGB';
      imgNum = add(Buffer.concat([
        Buffer.from('<< /Type /XObject /Subtype /Image /Width ' + pg.width + ' /Height ' + pg.height +
          ' /ColorSpace ' + cs + ' /BitsPerComponent 8 /Filter /DCTDecode /Length ' + pg.buf.length + ' >>\nstream\n', 'latin1'),
        pg.buf,
        Buffer.from('\nendstream', 'latin1')
      ]));
    } else {
      const colors = pg.channels === 4 ? 3 : (pg.channels === 1 ? 1 : 3);
      const rgbLen = pg.width * pg.height * colors;
      const rgb = Buffer.alloc(rgbLen);
      let alpha = null;
      if (pg.channels === 4) {
        alpha = Buffer.alloc(pg.width * pg.height);
        for (let i = 0, j = 0; i < pg.buf.length; i += 4, j++) {
          rgb[j * 3] = pg.buf[i]; rgb[j * 3 + 1] = pg.buf[i + 1]; rgb[j * 3 + 2] = pg.buf[i + 2];
          alpha[j] = pg.buf[i + 3];
        }
      } else {
        pg.buf.copy(rgb, 0, 0, rgbLen);
      }
      const z = zlib.deflateSync(rgb, { level: 6 });
      let za = null;
      if (alpha) {
        smaskNum = add('PLACEHOLDER_SMASK');
        za = zlib.deflateSync(alpha, { level: 6 });
      }
      imgNum = add(Buffer.concat([
        Buffer.from('<< /Type /XObject /Subtype /Image /Width ' + pg.width + ' /Height ' + pg.height +
          ' /ColorSpace ' + (colors === 1 ? '/DeviceGray' : '/DeviceRGB') + ' /BitsPerComponent 8 /Filter /FlateDecode' +
          (alpha ? ' /SMask ' + smaskNum + ' 0 R' : '') + ' /Length ' + z.length + ' >>\nstream\n', 'latin1'),
        z,
        Buffer.from('\nendstream', 'latin1')
      ]));
      if (alpha) {
        objs[smaskNum - 1] = Buffer.concat([
          Buffer.from('<< /Type /XObject /Subtype /Image /Width ' + pg.width + ' /Height ' + pg.height +
            ' /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ' + za.length + ' >>\nstream\n', 'latin1'),
          za,
          Buffer.from('\nendstream', 'latin1')
        ]);
      }
    }

    const content = 'q ' + w.toFixed(2) + ' 0 0 ' + h.toFixed(2) + ' ' + x.toFixed(2) + ' ' + y.toFixed(2) + ' cm /Im0 Do Q';
    const contentNum = add('<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream');
    const pageNum = add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + A4W + ' ' + A4H + '] /Resources << /XObject << /Im0 ' +
      imgNum + ' 0 R >> >> /Contents ' + contentNum + ' 0 R' + (rot ? ' /Rotate ' + rot : '') + ' >>');
    pageNums.push(pageNum);
  }

  const infoNum = add('<< /Producer (SARAB Tools) /Creator (SARAB Tools) >>');
  objs[1] = Buffer.from('<< /Type /Pages /Kids [' + pageNums.map(n => n + ' 0 R').join(' ') + '] /Count ' + pageNums.length + ' >>', 'latin1');

  const head = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1');
  const parts = [head];
  let pos = head.length;
  const offsets = [];
  for (let i = 0; i < objs.length; i++) {
    const chunk = Buffer.concat([Buffer.from((i + 1) + ' 0 obj\n', 'latin1'), objs[i], Buffer.from('\nendobj\n', 'latin1')]);
    offsets.push(pos);
    parts.push(chunk);
    pos += chunk.length;
  }
  const xrefPos = pos;
  let xref = 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
  for (const o of offsets) xref += String(o).padStart(10, '0') + ' 00000 n \n';
  xref += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R /Info ' + infoNum + ' 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}
/* ============================================================
   مولّد QR — جافاسكريبت صافي (بايت مود، تصحيح الأخطاء M)
   ============================================================ */

const QR = (() => {
  const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  (function () {
    let x = 1;
    for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11D; }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const mul = (a, b) => (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];

  function genPoly(n) {
    let g = [1];
    for (let i = 0; i < n; i++) {
      const next = new Array(g.length + 1).fill(0);
      for (let j = 0; j < g.length; j++) {
        next[j] ^= g[j];
        next[j + 1] ^= mul(g[j], EXP[i]);
      }
      g = next;
    }
    return g;
  }

  function rsEncode(data, ecLen) {
    const g = genPoly(ecLen);
    const res = new Uint8Array(data.length + ecLen);
    res.set(data, 0);
    for (let i = 0; i < data.length; i++) {
      const coef = res[i];
      if (coef !== 0) for (let j = 0; j < g.length; j++) res[i + j] ^= mul(g[j], coef);
    }
    return Array.from(res.slice(data.length));
  }

  // ECC M: [ecPerBlock, blocks1, dataPerBlock1, blocks2, dataPerBlock2]
  const M_TABLE = {
    1: [10, 1, 16, 0, 0], 2: [16, 1, 28, 0, 0], 3: [26, 1, 44, 0, 0], 4: [18, 2, 32, 0, 0],
    5: [24, 2, 43, 0, 0], 6: [16, 4, 27, 0, 0], 7: [18, 4, 31, 0, 0], 8: [22, 2, 38, 2, 39],
    9: [22, 3, 36, 2, 37], 10: [26, 4, 43, 1, 44], 11: [30, 1, 50, 4, 51], 12: [22, 6, 36, 2, 37],
    13: [22, 8, 37, 1, 38], 14: [24, 4, 40, 5, 41], 15: [24, 5, 41, 5, 42], 16: [28, 7, 45, 3, 46],
    17: [28, 10, 46, 1, 47], 18: [26, 9, 43, 4, 44], 19: [26, 3, 44, 11, 45], 20: [26, 3, 41, 13, 42]
  };

  const ALIGN = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38],
    8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50], 11: [6, 30, 54], 12: [6, 32, 58],
    13: [6, 34, 62], 14: [6, 26, 46, 66], 15: [6, 26, 48, 70], 16: [6, 26, 50, 74],
    17: [6, 30, 54, 78], 18: [6, 30, 56, 82], 19: [6, 30, 58, 86], 20: [6, 34, 62, 90]
  };

  function dataCapacity(v) {
    const t = M_TABLE[v];
    return t[1] * t[2] + t[3] * t[4];
  }

  function bitLen(n) { let c = 0; while (n !== 0) { c++; n >>>= 1; } return c; }

  function bchFormat(data) {
    let d = data << 10;
    while (bitLen(d) - bitLen(0x537) >= 0) d ^= 0x537 << (bitLen(d) - bitLen(0x537));
    return ((data << 10) | d) ^ 0x5412;
  }
  function bchVersion(version) {
    let d = version << 12;
    while (bitLen(d) - bitLen(0x1F25) >= 0) d ^= 0x1F25 << (bitLen(d) - bitLen(0x1F25));
    return (version << 12) | d;
  }

  function encodeData(text, version) {
    const bytes = Buffer.from(text, 'utf8');
    const capBits = dataCapacity(version) * 8;
    const lenBits = version < 10 ? 8 : 16;
    const bits = [];
    const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    push(4, 4); // byte mode
    push(bytes.length, lenBits);
    for (const b of bytes) push(b, 8);
    const term = Math.min(4, capBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const words = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      words.push(v);
    }
    let pad = 0xEC;
    while (words.length < dataCapacity(version)) { words.push(pad); pad = pad === 0xEC ? 0x11 : 0xEC; }
    return words;
  }

  function buildCodewords(words, version) {
    const t = M_TABLE[version];
    const ecLen = t[0];
    const blocks = [];
    let idx = 0;
    for (let i = 0; i < t[1]; i++) { blocks.push(words.slice(idx, idx + t[2])); idx += t[2]; }
    for (let i = 0; i < t[3]; i++) { blocks.push(words.slice(idx, idx + t[4])); idx += t[4]; }
    const ecs = blocks.map(b => rsEncode(b, ecLen));
    const out = [];
    const maxLen = Math.max(...blocks.map(b => b.length));
    for (let i = 0; i < maxLen; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
    for (let i = 0; i < ecLen; i++) for (const e of ecs) out.push(e[i]);
    return out;
  }

  function makeMatrix(version, codewords, maskPattern) {
    const size = version * 4 + 17;
    const mod = [];
    for (let i = 0; i < size; i++) mod.push(new Array(size).fill(null));

    function probe(row, col) {
      for (let r = -1; r <= 7; r++) {
        if (row + r < 0 || row + r >= size) continue;
        for (let c = -1; c <= 7; c++) {
          if (col + c < 0 || col + c >= size) continue;
          const on = (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
            (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
            (r >= 2 && r <= 4 && c >= 2 && c <= 4);
          mod[row + r][col + c] = on;
        }
      }
    }
    probe(0, 0); probe(size - 7, 0); probe(0, size - 7);

    const al = ALIGN[version] || [];
    for (const row of al) {
      for (const col of al) {
        if (mod[row][col] !== null) continue;
        for (let r = -2; r <= 2; r++) {
          for (let c = -2; c <= 2; c++) {
            mod[row + r][col + c] = (r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0));
          }
        }
      }
    }

    for (let r = 8; r < size - 8; r++) if (mod[r][6] === null) mod[r][6] = (r % 2 === 0);
    for (let c = 8; c < size - 8; c++) if (mod[6][c] === null) mod[6][c] = (c % 2 === 0);

    // معلومات التنسيق (المستوى M = 0)
    const fmt = bchFormat((0 << 3) | maskPattern);
    for (let i = 0; i < 15; i++) {
      const bit = ((fmt >> i) & 1) === 1;
      if (i < 6) mod[i][8] = bit;
      else if (i < 8) mod[i + 1][8] = bit;
      else mod[size - 15 + i][8] = bit;
      if (i < 8) mod[8][size - i - 1] = bit;
      else if (i < 9) mod[8][15 - i - 1 + 1] = bit;
      else mod[8][15 - i - 1] = bit;
    }
    mod[size - 8][8] = true;

    if (version >= 7) {
      const vbits = bchVersion(version);
      for (let i = 0; i < 18; i++) {
        const bit = ((vbits >> i) & 1) === 1;
        mod[Math.floor(i / 3)][i % 3 + size - 11] = bit;
        mod[i % 3 + size - 11][Math.floor(i / 3)] = bit;
      }
    }

    const maskFn = [
      (i, j) => (i + j) % 2 === 0,
      (i, j) => i % 2 === 0,
      (i, j) => j % 3 === 0,
      (i, j) => (i + j) % 3 === 0,
      (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
      (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
      (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
      (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0
    ][maskPattern];

    let inc = -1, row = size - 1, bitIndex = 7, byteIndex = 0;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (;;) {
        for (let c = 0; c < 2; c++) {
          if (mod[row][col - c] === null) {
            let dark = false;
            if (byteIndex < codewords.length) dark = (((codewords[byteIndex] >>> bitIndex) & 1) === 1);
            if (maskFn(row, col - c)) dark = !dark;
            mod[row][col - c] = dark;
            bitIndex--;
            if (bitIndex === -1) { byteIndex++; bitIndex = 7; }
          }
        }
        row += inc;
        if (row < 0 || row >= size) { row -= inc; inc = -inc; break; }
      }
    }
    return mod;
  }

  function penalty(mod) {
    const size = mod.length;
    let score = 0;
    // قواعد الجزاء الأساسية (١، ٢، ٤)
    for (let i = 0; i < size; i++) {
      let runR = 1, runC = 1;
      for (let j = 1; j < size; j++) {
        if (mod[i][j] === mod[i][j - 1]) runR++; else { if (runR >= 5) score += 3 + (runR - 5); runR = 1; }
        if (mod[j][i] === mod[j - 1][i]) runC++; else { if (runC >= 5) score += 3 + (runC - 5); runC = 1; }
      }
      if (runR >= 5) score += 3 + (runR - 5);
      if (runC >= 5) score += 3 + (runC - 5);
    }
    for (let i = 0; i < size - 1; i++) {
      for (let j = 0; j < size - 1; j++) {
        const v = mod[i][j];
        if (v === mod[i][j + 1] && v === mod[i + 1][j] && v === mod[i + 1][j + 1]) score += 3;
      }
    }
    let dark = 0;
    for (let i = 0; i < size; i++) for (let j = 0; j < size; j++) if (mod[i][j]) dark++;
    const ratio = Math.abs(dark * 100 / (size * size) - 50);
    score += Math.floor(ratio / 5) * 10;
    return score;
  }

  function make(text, opts) {
    const o = opts || {};
    const bytes = Buffer.from(text, 'utf8');
    let version = 0;
    for (let v = 1; v <= 20; v++) {
      const lenBits = v < 10 ? 8 : 16;
      if (4 + lenBits + bytes.length * 8 <= dataCapacity(v) * 8) { version = v; break; }
    }
    if (!version) throw new Error('النص طويل أوي على QR، قصّره شوية');
    const words = encodeData(text, version);
    const cw = buildCodewords(words, version);
    let best = null, bestScore = Infinity, bestMask = 0;
    if (o.mask !== undefined && o.mask !== null) {
      const m = makeMatrix(version, cw, o.mask);
      return { matrix: m, version, mask: o.mask };
    }
    for (let mask = 0; mask < 8; mask++) {
      const m = makeMatrix(version, cw, mask);
      const s = penalty(m);
      if (s < bestScore) { bestScore = s; best = m; bestMask = mask; }
    }
    return { matrix: best, version, mask: bestMask };
  }

  function toPng(text, opts) {
    const o = opts || {};
    const { matrix } = make(text);
    const scale = o.scale || 8;
    const quiet = 4;
    const n = matrix.length;
    const size = (n + quiet * 2) * scale;
    const px = Buffer.alloc(size * size, 255);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (!matrix[y][x]) continue;
        for (let dy = 0; dy < scale; dy++) {
          const rowStart = ((y + quiet) * scale + dy) * size + (x + quiet) * scale;
          px.fill(0, rowStart, rowStart + scale);
        }
      }
    }
    return pngEncode(size, size, 1, px);
  }

  return { make, toPng };
})();
/* ============================================================
   محرك الميديا: ffmpeg (لو موجود) أو بيتم تجهيزه مرة واحدة
   ============================================================ */

const FFMPEG_URLS = [
  'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64',
  'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-arm64'
];

let ffmpegPath = '';
let ffmpegTried = false;
let ffmpegBusy = null;

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const o = opts || {};
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(e);
    }
    const out = [], errOut = [];
    let done = false;
    const timer = setTimeout(() => {
      if (!done) { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } reject(new Error('العملية خدت وقت طويل أوي')); }
    }, o.timeout || 180000);
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => errOut.push(d));
    child.on('error', e => { done = true; clearTimeout(timer); reject(e); });
    child.on('close', code => {
      done = true; clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(errOut).toString('utf8');
      if (code === 0) resolve({ code, stdout, stderr });
      else {
        const e = new Error((stderr || stdout || 'فشل تنفيذ الأمر').slice(-600));
        e.code = code; e.stdout = stdout; e.stderr = stderr;
        reject(e);
      }
    });
  });
}

function probeFfmpeg(p) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(p, ['-version'], { stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { return resolve(false); }
    let got = '';
    child.stdout.on('data', d => { got += d.toString(); });
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0 && /ffmpeg version/i.test(got)));
  });
}

async function downloadToFile(urlStr, destPath) {
  const f = fs.createWriteStream(destPath);
  await new Promise((resolve, reject) => {
    const go = (u, hops) => {
      if (hops > 6) return reject(new Error('تحويلات كتير'));
      const url = new URL(u);
      const lib = url.protocol === 'http:' ? http : https;
      const req = lib.get({ hostname: url.hostname, port: url.port || undefined, path: url.pathname + url.search, headers: { 'user-agent': 'sarab-tools' } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return go(new URL(res.headers.location, u).toString(), hops + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('كود ' + res.statusCode)); }
        res.pipe(f);
        res.on('end', resolve);
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(300000, () => req.destroy(new Error('التحميل اتأخر')));
    };
    go(urlStr, 0);
  });
  await new Promise(r => f.end(r));
}

async function ensureFfmpeg(notify) {
  if (ffmpegPath) return ffmpegPath;
  if (ffmpegBusy) return ffmpegBusy;
  ffmpegBusy = (async () => {
    const say = (t) => { try { if (notify) notify(t); } catch (e) { /* ignore */ } };
    const candidates = [];
    if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
    candidates.push(path.join(BIN_DIR, 'ffmpeg'));
    candidates.push('/usr/bin/ffmpeg');
    candidates.push('/usr/local/bin/ffmpeg');
    candidates.push('/opt/instinct/media/bin/ffmpeg');
    candidates.push('ffmpeg');
    for (const c of candidates) {
      if (c === 'ffmpeg' || fs.existsSync(c)) {
        if (await probeFfmpeg(c)) {
          ffmpegPath = c;
          state.ffmpegPath = c;
          saveState();
          return c;
        }
      }
    }
    // مش موجود → نجهزه مرة واحدة
    say('بجهز محرك الميديا أول مرة... استنى شوية ⏳');
    const target = path.join(BIN_DIR, 'ffmpeg');
    const part = target + '.part';
    for (const url of FFMPEG_URLS) {
      try {
        console.log('[ffmpeg] downloading ' + url);
        rmQuiet(part);
        await downloadToFile(url, part);
        const sz = statSize(part);
        if (sz < 5 * 1024 * 1024) { rmQuiet(part); continue; }
        try { fs.unlinkSync(target); } catch (e) { /* ignore */ }
        fs.renameSync(part, target);
        fs.chmodSync(target, 0o755);
        if (await probeFfmpeg(target)) {
          ffmpegPath = target;
          state.ffmpegPath = target;
          saveState();
          console.log('[ffmpeg] ready at ' + target + ' (' + sz + ' bytes)');
          return target;
        }
        rmQuiet(target);
      } catch (e) {
        console.log('[ffmpeg] download failed: ' + e.message);
        rmQuiet(part);
      }
    }
    return '';
  })();
  try {
    return await ffmpegBusy;
  } finally {
    ffmpegBusy = null;
    ffmpegTried = true;
  }
}

async function ffmpegRun(args, opts) {
  const bin = await ensureFfmpeg(opts && opts.notify);
  if (!bin) {
    const e = new Error('محْرَك الميديا مش متاح على السيرفر دلوقتي');
    e.noMedia = true;
    throw e;
  }
  return run(bin, ['-hide_banner', '-loglevel', 'error', '-y'].concat(args), opts);
}

async function mediaInfo(filePath) {
  const bin = await ensureFfmpeg();
  if (!bin) { const e = new Error('محرك الميديا مش متاح'); e.noMedia = true; throw e; }
  // ffmpeg -i بيطبع معلومات على stderr
  const res = await run(bin, ['-hide_banner', '-i', filePath], { timeout: 60000 }).catch(e => e);
  const txt = (res && (res.stderr || res.stdout)) || '';
  const vm = txt.match(/Video:.*?(\d{2,5})x(\d{2,5})/);
  const dur = txt.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
  return {
    text: txt,
    width: vm ? parseInt(vm[1], 10) : 0,
    height: vm ? parseInt(vm[2], 10) : 0,
    duration: dur ? (parseInt(dur[1], 10) * 3600 + parseInt(dur[2], 10) * 60 + parseFloat(dur[3])) : 0
  };
}
/* ============================================================
   تنفيذ الأدوات
   ============================================================ */

function sniffType(p) {
  const fd = fs.openSync(p, 'r');
  const head = Buffer.alloc(16);
  try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
  if (head[0] === 0xFF && head[1] === 0xD8) return 'jpeg';
  if (head.readUInt32BE(0) === 0x89504E47) return 'png';
  if (head.slice(0, 4).toString('binary') === 'RIFF' && head.slice(8, 12).toString('binary') === 'WEBP') return 'webp';
  if (head.slice(0, 4).toString('binary') === 'GIF8') return 'gif';
  if (head[0] === 0x50 && head[1] === 0x4B) return 'zip';
  const s = head.slice(4, 8).toString('binary');
  if (s === 'ftyp') return 'mp4';
  if (head.readUInt32BE(0) === 0x1A45DFA3) return 'mkv';
  return 'bin';
}

/* ---------------------------------------------------- صور ← PDF */
async function opImagesToPdf(items, outPath) {
  // items: [{path}] — نقرا كل صورة لوحدها عشان الذاكرة تفضل صغيرة
  const pages = [];
  for (const it of items) {
    let kind = sniffType(it.path);
    let p = it.path;
    if (kind !== 'jpeg' && kind !== 'png') {
      const conv = tmpPath('.jpg');
      await ffmpegRun(['-i', p, '-frames:v', '1', '-q:v', '2', conv]);
      p = conv;
      kind = 'jpeg';
    }
    if (kind === 'jpeg') {
      const info = jpegInfo(fs.readFileSync(p));
      const rot = info.orientation === 6 ? 90 : info.orientation === 8 ? 270 : info.orientation === 3 ? 180 : 0;
      pages.push({ kind: 'jpeg', file: p, buf: fs.readFileSync(p), width: info.width, height: info.height, channels: info.components, rotate: rot });
    } else {
      const dec = pngDecode(fs.readFileSync(p));
      pages.push({ kind: 'rgb', file: p, buf: dec.data, width: dec.width, height: dec.height, channels: dec.channels, rotate: 0 });
    }
  }
  const buf = pdfBuild(pages);
  fs.writeFileSync(outPath, buf);
  return { path: outPath, pages: pages.length, size: buf.length };
}

/* ------------------------------------------------ عمليات الصور */
async function opCompress(src, outPath) {
  const kind = sniffType(src);
  const isAlpha = kind === 'png' || kind === 'webp';
  const out = outPath || tmpPath(isAlpha ? '.png' : '.jpg');
  const vf = "scale='min(1600,iw)':-2";
  if (isAlpha) await ffmpegRun(['-i', src, '-vf', vf, '-frames:v', '1', '-compression_level', '9', out]);
  else await ffmpegRun(['-i', src, '-vf', vf, '-frames:v', '1', '-q:v', '4', out]);
  return out;
}

const CROP_RATIOS = {
  '1:1': ['min(iw,ih)', 'min(iw,ih)'],
  '4:5': ['min(iw,ih*4/5)', 'min(ih,iw*5/4)'],
  '16:9': ['min(iw,ih*16/9)', 'min(ih,iw*9/16)']
};

async function opCrop(src, ratio, outPath) {
  const r = CROP_RATIOS[ratio] || CROP_RATIOS['1:1'];
  const out = outPath || tmpPath('.jpg');
  const w = r[0].replace(/'/g, ''), h = r[1].replace(/'/g, '');
  await ffmpegRun(['-i', src, '-vf', "crop='" + w + "':'" + h + "'", '-frames:v', '1', '-q:v', '2', out]);
  return out;
}

async function opRotate(src, deg, outPath) {
  const out = outPath || tmpPath('.jpg');
  const vf = deg === 90 ? 'transpose=1' : deg === 270 || deg === -90 ? 'transpose=2' : 'hflip,vflip';
  await ffmpegRun(['-i', src, '-vf', vf, '-frames:v', '1', '-q:v', '2', out]);
  return out;
}

async function opSticker(src, outPath) {
  const out = outPath || tmpPath('.webp');
  const vf = 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';
  await ffmpegRun(['-i', src, '-vf', vf, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '90', '-loop', '0', out]);
  return out;
}

async function opVideoToAudio(src, outPath) {
  const out = outPath || tmpPath('.mp3');
  await ffmpegRun(['-i', src, '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k', out], { timeout: 600000 });
  return out;
}

/* --------------------------------------------------- ZIP / UNZIP */
function opZip(items, outPath) {
  const files = items.map((it, i) => ({ name: it.name || ('file' + (i + 1)), path: it.path }));
  const r = zipCreate(files, outPath);
  return { path: outPath, count: r.count, size: r.size };
}

function opUnzip(zipPath, destDir) {
  const buf = fs.readFileSync(zipPath);
  const entries = zipRead(buf);
  const saved = [];
  for (const e of entries) {
    const clean = safeName(e.name.replace(/^.*[\\/]/, ''), 'file');
    let name = clean;
    let n = 1;
    while (saved.some(s => s.name === name)) {
      const ext = path.extname(clean);
      name = path.basename(clean, ext) + '-' + (n++) + ext;
    }
    const p = path.join(destDir, name);
    fs.writeFileSync(p, e.data);
    saved.push({ name, path: p, size: e.size });
  }
  return saved;
}

/* -------------------------------------------------------- أدوات نص */
function opPassword(len, symbols) {
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const syms = '!@#$%&*?-_=+';
  const all = lower + upper + digits + (symbols ? syms : '');
  const pick = (set) => set[crypto.randomInt(set.length)];
  const chars = [pick(lower), pick(upper), pick(digits)];
  if (symbols) chars.push(pick(syms));
  while (chars.length < len) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    const t = chars[i]; chars[i] = chars[j]; chars[j] = t;
  }
  return chars.join('');
}

function normalizeExpr(input) {
  let s = String(input || '');
  s = s.replace(/[٠-٩۰-۹]/g, d => AR_DIGITS[d] || d);
  s = s.replace(/[×xX]/g, '*').replace(/[÷]/g, '/').replace(/[−–—]/g, '-').replace(/،/g, ',');
  s = s.replace(/\s+/g, '');
  return s;
}

function opCalc(input) {
  const src = normalizeExpr(input);
  if (!src) throw new Error('مفيش حساب مكتوب');
  if (src.length > 120) throw new Error('الحساب طويل أوي');
  if (!/^[0-9+\-*/^().,%]+$/.test(src)) throw new Error('فيه رموز مش مفهومة في الحساب');
  let i = 0;
  const peek = () => src[i];
  function number() {
    const start = i;
    while (i < src.length && /[0-9.]/.test(src[i])) i++;
    if (start === i) throw new Error('الحساب مش مظبوط');
    const v = parseFloat(src.slice(start, i));
    if (!isFinite(v)) throw new Error('رقم غير صالح');
    return v;
  }
  function factor() {
    if (peek() === '-') { i++; return -factor(); }
    if (peek() === '+') { i++; return factor(); }
    if (peek() === '(') {
      i++;
      const v = expr();
      if (peek() !== ')') throw new Error('فيه قوس ناقص');
      i++;
      return v;
    }
    return number();
  }
  function power() {
    const base = factor();
    if (peek() === '^') { i++; return Math.pow(base, power()); }
    return base;
  }
  function term() {
    let v = power();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = src[i++];
      const r = power();
      if (op === '*') v *= r;
      else if (op === '/') { if (r === 0) throw new Error('مش ممكن القسمة على صفر'); v /= r; }
      else v = v % r;
    }
    return v;
  }
  function expr() {
    let v = term();
    while (peek() === '+' || peek() === '-') {
      const op = src[i++];
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  const val = expr();
  if (i !== src.length) throw new Error('الحساب مش مظبوط، راجع الأرقام');
  if (!isFinite(val)) throw new Error('الناتج مش رقم صالح');
  const rounded = Math.round(val * 1e10) / 1e10;
  return { value: rounded, text: String(rounded) };
}

function opHash(text) {
  const b = Buffer.from(text, 'utf8');
  return {
    md5: crypto.createHash('md5').update(b).digest('hex'),
    sha1: crypto.createHash('sha1').update(b).digest('hex'),
    sha256: crypto.createHash('sha256').update(b).digest('hex')
  };
}

function opBase64Encode(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}
function opBase64Decode(text) {
  const clean = String(text).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = clean + '='.repeat((4 - clean.length % 4) % 4);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) throw new Error('النص ده مش Base64 صحيح');
  const buf = Buffer.from(padded, 'base64');
  if (!buf.length && clean.length) throw new Error('النص ده مش Base64 صحيح');
  return buf;
}
/* ============================================================
   الواجهة: النصوص، الأزرار، المساعدة
   ============================================================ */

const OWNER_USERNAME = 's_oxn';

const TOOLS = {
  pdf: { icon: '🖼', name: 'صور ← PDF' },
  comp: { icon: '🗜', name: 'ضغط صور' },
  crop: { icon: '✂️', name: 'قص صورة' },
  rot: { icon: '🔄', name: 'تدوير صورة' },
  stick: { icon: '🎨', name: 'ستيكر من صورة' },
  audio: { icon: '🎬', name: 'فيديو ← صوت' },
  zip: { icon: '📦', name: 'ضغط ملفات ZIP' },
  unzip: { icon: '📂', name: 'فك ضغط ZIP' },
  qr: { icon: '🔗', name: 'QR لينك' },
  wifi: { icon: '📶', name: 'QR واي فاي' },
  pass: { icon: '🔐', name: 'توليد باسورد' },
  calc: { icon: '🧮', name: 'آلة حاسبة' },
  hash: { icon: '#️⃣', name: 'هاش' },
  b64: { icon: '🔡', name: 'Base64' }
};

function mainMenuKb(isOwner) {
  const rows = [
    [{ t: '🖼 صور ← PDF', d: 't:pdf' }, { t: '🗜 ضغط صور', d: 't:comp' }],
    [{ t: '✂️ قص صورة', d: 't:crop' }, { t: '🔄 تدوير صورة', d: 't:rot' }],
    [{ t: '🎨 ستيكر من صورة', d: 't:stick' }, { t: '🎬 فيديو ← صوت', d: 't:audio' }],
    [{ t: '📦 ضغط ملفات ZIP', d: 't:zip' }, { t: '📂 فك ضغط ZIP', d: 't:unzip' }],
    [{ t: '🔗 QR لينك', d: 't:qr' }, { t: '📶 QR واي فاي', d: 't:wifi' }],
    [{ t: '🔐 توليد باسورد', d: 't:pass' }, { t: '🧮 آلة حاسبة', d: 't:calc' }],
    [{ t: '#️⃣ هاش', d: 't:hash' }, { t: '🔡 Base64', d: 't:b64' }],
    [{ t: '❓ مساعدة كاملة', d: 'h:menu' }, { t: '📞 المالك', url: 'https://t.me/' + OWNER_USERNAME }]
  ];
  if (isOwner) rows.push([{ t: '👑 لوحة التحكم', d: 'o:panel' }]);
  return kb(rows);
}

function menuText() {
  return [
    '🛠 <b>أدوات سراب</b>',
    '',
    'اختار الأداة اللي محتاجها من الزراير تحت 👇',
    'كل أداة هقولك جواها تعمل إيه خطوة بخطوة.',
    '',
    'مش عارف تبدأ منين؟ اضغط <b>❓ مساعدة كاملة</b> وهتلاقي شرح كل أداة.'
  ].join('\n');
}

const TOOL_INTRO = {
  pdf: [
    '🖼 <b>صور ← PDF</b>',
    '',
    'ابعتلي الصور اللي عايز تحولها لملف PDF واحد.',
    '• تقدر تبعت صورة ورا صورة، أو تبعتهم مرة واحدة كملفات.',
    '• أقصى عدد <b>30 صورة</b> في الملف.',
    '• لما تخلص اضغط <b>✅ اعمل PDF</b>.'
  ].join('\n'),
  comp: [
    '🗜 <b>ضغط صور</b>',
    '',
    'ابعتلي الصورة (أو أكتر) وأنا هصغّر حجمها وأبعتهالك تاني.',
    '• الصورة بتفضل واضحة، بس حجمها بيقل عشان تتبعت وتتحفظ بسهولة.',
    '• لو الصورة فيها خلفية شفافة هتفضل شفافة.'
  ].join('\n'),
  crop: [
    '✂️ <b>قص صورة</b>',
    '',
    'ابعتلي الصورة، وبعدين اختار الشكل اللي عايزه:',
    '• <b>مربع 1:1</b> — زي صور البروفايل.',
    '• <b>طولي 4:5</b> — زي صور انستجرام.',
    '• <b>عرضي 16:9</b> — زي صور البانرات.',
    'هقص من النص وأسيب أحسن جزء في الصورة.'
  ].join('\n'),
  rot: [
    '🔄 <b>تدوير صورة</b>',
    '',
    'ابعتلي الصورة، وبعدين اختار اتجاه الدوران:',
    '↻ 90 درجة مع عقارب الساعة، ↺ 90 عكس عقارب الساعة، أو 180 درجة (قلب الصورة).'
  ].join('\n'),
  stick: [
    '🎨 <b>ستيكر من صورة</b>',
    '',
    'ابعتلي أي صورة وأنا هحولها ستيكر جاهز للاستخدام في تليجرام.',
    '• الستيكر بيطلع 512×512 وبيشتغل في أي شات.',
    '• أحسن نتيجة مع صورة فيها حاجة واضحة في النص.'
  ].join('\n'),
  audio: [
    '🎬 <b>فيديو ← صوت</b>',
    '',
    'ابعتلي الفيديو (أو المقطع الصوتي) وأنا هطلعلك الصوت منه لوحده MP3.',
    '• يشتغل مع MP4 و MOV و MKV ومعظم الصيغ.',
    '• الملف بيطلع بجودة كويسة وحجم صغير.'
  ].join('\n'),
  zip: [
    '📦 <b>ضغط ملفات ZIP</b>',
    '',
    'ابعتلي الملفات اللي عايز تضغطها (أي نوع: صور، PDF، نصوص...).',
    '• تقدر تبعت لحد <b>20 ملف</b>.',
    '• لما تخلص اضغط <b>✅ اعمل ZIP</b>.'
  ].join('\n'),
  unzip: [
    '📂 <b>فك ضغط ZIP</b>',
    '',
    'ابعتلي ملف الـ ZIP وأنا هفك الضغط وأبعتلك اللي جواه.',
    '• لو الملفات كتير هبعتلك أول 10 وأقولك الباقي.',
    '• الملفات اللي عليها كلمة سر مش هتفتح.'
  ].join('\n'),
  qr: [
    '🔗 <b>QR لينك</b>',
    '',
    'ابعتلي اللينك (أو أي نص) وأنا هعملك صورة QR تكبرها وتقراها بأي كاميرا.'
  ].join('\n'),
  wifi: [
    '📶 <b>QR واي فاي</b>',
    '',
    'هعملك QR يخلي أي حد يوصل للواي فاي من غير ما يكتب الباسورد.',
    '١. ابعتلي <b>اسم الشبكة</b>.',
    '٢. بعدها ابعتلي <b>الباسورد</b>.',
    '٣. اختار نوع الحماية (WPA/WPA2 في الغالب).'
  ].join('\n'),
  pass: [
    '🔐 <b>توليد باسورد</b>',
    '',
    'هعملك باسورد قوي عشوائي مش سهل يتخمن.',
    'اختار الطول اللي يناسبك، ولو محتاج رموز (زي @ # !) اختار <b>مع رموز</b>.'
  ].join('\n'),
  calc: [
    '🧮 <b>آلة حاسبة</b>',
    '',
    'اضغط الأرقام والعمليات من الزراير، وبعدين <b>=</b> يطلعلك الناتج.',
    '• بتدعم الجمع والطرح والضرب والقسمة والأقواس والأس (^).',
    '• تقدر كمان تبعتلي الحساب مكتوب في رسالة وأنا أحسبه.'
  ].join('\n'),
  hash: [
    '#️⃣ <b>هاش</b>',
    '',
    'ابعتلي أي نص وأنا هطلعلك بصمته: MD5 و SHA1 و SHA256.',
    '• الهاش بيستخدم في التحقق من الملفات والباسوردات، ومش ممكن ترجع النص منه.'
  ].join('\n'),
  b64: [
    '🔡 <b>Base64</b>',
    '',
    'اختار <b>تشفير</b> تحول نص لكود Base64، أو <b>فك</b> ترجع الكود لنصه الأصلي.',
    'بعدها ابعتلي النص.'
  ].join('\n')
};

const HELP_TOPICS = [
  { d: 'pdf', t: '🖼 صور ← PDF' },
  { d: 'comp', t: '🗜 ضغط صور' },
  { d: 'crop', t: '✂️ قص صورة' },
  { d: 'rot', t: '🔄 تدوير صورة' },
  { d: 'stick', t: '🎨 ستيكر من صورة' },
  { d: 'audio', t: '🎬 فيديو ← صوت' },
  { d: 'zip', t: '📦 ضغط وفك ضغط ZIP' },
  { d: 'qr', t: '🔗 QR لينك' },
  { d: 'wifi', t: '📶 QR واي فاي' },
  { d: 'pass', t: '🔐 توليد باسورد' },
  { d: 'calc', t: '🧮 آلة حاسبة' },
  { d: 'hash', t: '#️⃣ هاش' },
  { d: 'b64', t: '🔡 Base64' }
];

const HELP_EXTRA = {
  zip: [
    '',
    '<b>وفك الضغط:</b>',
    'ابعت ملف ZIP وأنا أفكه وأبعتلك اللي جواه واحد واحد.'
  ]
};

function helpMenuKb() {
  const rows = [];
  for (let i = 0; i < HELP_TOPICS.length; i += 2) {
    const row = [{ t: HELP_TOPICS[i].t, d: 'h:' + HELP_TOPICS[i].d }];
    if (HELP_TOPICS[i + 1]) row.push({ t: HELP_TOPICS[i + 1].t, d: 'h:' + HELP_TOPICS[i + 1].d });
    rows.push(row);
  }
  rows.push([{ t: '🔙 رجوع للقائمة', d: 'm:menu' }]);
  return kb(rows);
}

function helpText(topic) {
  if (!topic) {
    return [
      '❓ <b>المساعدة الكاملة</b>',
      '',
      'كل أداة ليها شرح لوحدها. اختار الأداة اللي عايز تعرفها:',
      '',
      '• <b>صور ← PDF</b>: تحول صورك لملف PDF واحد يتبعت و يتطبع.',
      '• <b>ضغط صور</b>: تصغّر حجم الصورة من غير ما تخرب شكلها.',
      '• <b>قص وتدوير</b>: تظبط مقاس الصورة أو تلفها.',
      '• <b>ستيكر</b>: تحول صورة لستيكر تليجرام.',
      '• <b>فيديو ← صوت</b>: تطلع الصوت من الفيديو MP3.',
      '• <b>ZIP</b>: تضغط ملفات كتير في ملف واحد، أو تفك ضغط ملف.',
      '• <b>QR</b>: تعمل كود للينك أو للواي فاي.',
      '• <b>باسورد / هاش / Base64 / حاسبة</b>: أدوات سريعة للشغل والدراسة.'
    ].join('\n');
  }
  const intro = TOOL_INTRO[topic] || '';
  const extra = (HELP_EXTRA[topic] || []).join('\n');
  return intro + (extra ? '\n' + extra : '');
}

function cancelKb() {
  return kb([[{ t: '❌ إلغاء', d: 'act:cancel' }, { t: '🏠 القائمة', d: 'm:menu' }]]);
}

function toolKb(tool, extraRows) {
  const rows = (extraRows || []).slice();
  rows.push([{ t: '🏠 القائمة', d: 'm:menu' }, { t: '❌ إلغاء', d: 'act:cancel' }]);
  return kb(rows);
}
/* ============================================================
   منطق المحادثة: الرسائل، الأزرار، وكل أداة
   ============================================================ */

function isOwner(id) { return Number(state.ownerId) === Number(id); }

function touchUser(from) {
  if (!from || !from.id) return null;
  const id = String(from.id);
  const now = Date.now();
  let u = state.users[id];
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || (from.username ? '@' + from.username : 'مستخدم');
  if (!u) {
    u = { id: Number(from.id), name, username: from.username || '', first: now, last: now, n: 0, tools: {}, banned: false };
    state.users[id] = u;
    if (state.summary.day !== dayKey()) { /* التصفير بيتعمل في record */ }
  } else {
    u.name = name;
    u.username = from.username || u.username || '';
    u.last = now;
  }
  state.summary.users = Object.keys(state.users).length;
  saveState();
  return u;
}

function record(userId, tool, note) {
  const id = String(userId);
  const u = state.users[id];
  const today = dayKey();
  if (state.summary.day !== today) {
    state.summary = { day: today, actions: 0, users: Object.keys(state.users).length, tools: {}, errors: 0 };
  }
  state.summary.actions++;
  state.totalActions++;
  if (tool) state.summary.tools[tool] = (state.summary.tools[tool] || 0) + 1;
  if (u) {
    u.n = (u.n || 0) + 1;
    if (tool) u.tools[tool] = (u.tools[tool] || 0) + 1;
  }
  state.actions.push({ ts: Date.now(), uid: Number(userId), tool: tool || '', note: String(note || '').slice(0, 80) });
  if (state.actions.length > 400) state.actions.splice(0, state.actions.length - 400);
  saveState();
  if (state.feed && state.ownerId && Number(state.ownerId) !== Number(userId)) {
    const who = u ? (u.name + (u.username ? ' @' + u.username : '') + ' (' + userId + ')') : String(userId);
    sendText(state.ownerId, '📡 <b>' + esc(TOOLS[tool] ? TOOLS[tool].name : (tool || 'حركة')) + '</b>\n👤 ' + esc(who) + '\n🕐 ' + stamp(), null, null).catch(() => {});
  }
}

function recordError(userId, where, err) {
  const msg = (err && err.message ? err.message : String(err)).slice(0, 300);
  state.errors.push({ ts: Date.now(), uid: Number(userId) || 0, where: String(where || ''), msg });
  if (state.errors.length > 150) state.errors.splice(0, state.errors.length - 150);
  state.summary.errors = (state.summary.errors || 0) + 1;
  saveState();
  console.log('[error] ' + where + ': ' + msg);
}

const rateMap = new Map();
function rateLimited(userId) {
  const now = Date.now();
  let r = rateMap.get(userId);
  if (!r || now - r.start > 5 * 60 * 1000) { r = { start: now, n: 0 }; rateMap.set(userId, r); }
  r.n++;
  return r.n > 40;
}

/* ------------------------------------------------ الاشتراك الإجباري */
const FORCE_SUB = [
  { id: '-1003550111999', url: 'https://t.me/S9XNN', label: '📢 القناة' },
  { id: '-1003951532234', url: 'https://t.me/sarab0y', label: '👥 الجروب' }
];
const subBroken = new Set();
const subNotified = new Set();
const subCache = new Map();

function notifySubBroken(ch, msg) {
  if (!state.ownerId || subNotified.has(ch.id)) return;
  subNotified.add(ch.id);
  sendText(state.ownerId, '⚠️ <b>التحقق من الاشتراك مش شغال في ' + esc(ch.label) + '</b>\n' +
    esc(String(msg || '').slice(0, 140)) + '\n\nضيف <b>@SarabToolsBot</b> أدمن في ' + esc(ch.label) +
    ' عشان التحقق يشتغل. لحد ما تعملها، كل الناس هتعدي.', null).catch(() => {});
}

async function checkSub(userId) {
  if (state.forceSub === false) return true;
  if (isOwner(userId)) return true;
  const ttl = Number(process.env.SUB_CACHE_MS || 600000);
  const c = subCache.get(String(userId));
  if (ttl > 0 && c && Date.now() - c.ts < ttl) return true;
  for (const ch of FORCE_SUB) {
    if (subBroken.has(ch.id)) continue;
    try {
      const m = await api('getChatMember', { chat_id: ch.id, user_id: Number(userId) });
      if (!m || ['left', 'kicked'].includes(m.status)) return false;
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (/user not found|PARTICIPANT_ID_INVALID/i.test(msg)) return false;
      subBroken.add(ch.id);
      recordError(userId, 'sub-check', e);
      notifySubBroken(ch, msg);
    }
  }
  subCache.set(String(userId), { ts: Date.now() });
  return true;
}

function subKb() {
  return kb([
    [{ t: '📢 القناة', url: 'https://t.me/S9XNN' }],
    [{ t: '👥 الجروب', url: 'https://t.me/sarab0y' }],
    [{ t: 'تحققت ✅', d: 'sub:check' }]
  ]);
}

async function sendSubGate(chatId) {
  await sendText(chatId, '🔒 <b>البوت لأعضاء القناة والجروب بس.</b>\nاشترك فيهم الأول، وبعدين دوس «تحققت» ✅', subKb());
}

async function resumePrompt(chatId, userId) {
  const s = sessions.get(userId);
  if (!s || !s.tool) { await sendText(chatId, menuText(), mainMenuKb(isOwner(userId))); return; }
  const intro = TOOL_INTRO[s.tool] || '';
  if (s.tool === 'pdf' || s.tool === 'zip') {
    const n = (s.data.items || []).length;
    const label = s.tool === 'pdf' ? '✅ اعمل PDF (' + n + ')' : '✅ اعمل ZIP (' + n + ')';
    await sendText(chatId, 'تمام ✅ كمل من هنا 👇\n\n' + intro, kb([
      [{ t: label, d: 'act:done' }],
      [{ t: '🏠 القائمة', d: 'm:menu' }, { t: '❌ إلغاء', d: 'act:cancel' }]
    ]));
    return;
  }
  if (s.tool === 'calc') { await sendCalc(chatId, null); return; }
  if (s.tool === 'pass') {
    await sendText(chatId, intro, kb([
      [{ t: '8', d: 'pw:8:0' }, { t: '12', d: 'pw:12:0' }, { t: '16', d: 'pw:16:0' }],
      [{ t: '20', d: 'pw:20:1' }, { t: '24', d: 'pw:24:1' }, { t: '32', d: 'pw:32:1' }],
      [{ t: '🏠 القائمة', d: 'm:menu' }]
    ]));
    return;
  }
  await sendText(chatId, 'تمام ✅ كمل من هنا 👇\n\n' + intro, cancelKb());
}

/* ------------------------------------------------------------ ملفات */
async function grabFile(msg) {
  if (msg.photo && msg.photo.length) {
    const ph = msg.photo[msg.photo.length - 1];
    const r = await downloadTgFile(ph.file_id, '.jpg');
    return { path: r.path, size: r.size, name: 'photo.jpg', kind: 'image' };
  }
  if (msg.document) {
    const d = msg.document;
    const r = await downloadTgFile(d.file_id, path.extname(d.file_name || '') || '.bin');
    return { path: r.path, size: r.size, name: d.file_name || 'file', kind: 'document', mime: d.mime_type || '' };
  }
  if (msg.video) {
    const r = await downloadTgFile(msg.video.file_id, '.mp4');
    return { path: r.path, size: r.size, name: msg.video.file_name || 'video.mp4', kind: 'video' };
  }
  if (msg.audio) {
    const r = await downloadTgFile(msg.audio.file_id, path.extname(msg.audio.file_name || '') || '.mp3');
    return { path: r.path, size: r.size, name: msg.audio.file_name || 'audio.mp3', kind: 'audio' };
  }
  if (msg.voice) {
    const r = await downloadTgFile(msg.voice.file_id, '.ogg');
    return { path: r.path, size: r.size, name: 'voice.ogg', kind: 'audio' };
  }
  if (msg.video_note) {
    const r = await downloadTgFile(msg.video_note.file_id, '.mp4');
    return { path: r.path, size: r.size, name: 'video-note.mp4', kind: 'video' };
  }
  if (msg.animation) {
    const r = await downloadTgFile(msg.animation.file_id, '.mp4');
    return { path: r.path, size: r.size, name: 'animation.mp4', kind: 'video' };
  }
  return null;
}

function isImageFile(f) {
  if (!f) return false;
  if (f.kind === 'image') return true;
  if (f.mime && /^image\//i.test(f.mime)) return true;
  const t = sniffType(f.path);
  return t === 'jpeg' || t === 'png' || t === 'webp' || t === 'gif';
}

/* --------------------------------------------------------- المساعدة */
async function sendToolIntro(chatId, tool) {
  const s = getSession(chatId);
  s.tool = tool;
  s.data = {};
  s.step = 'start';
  const intro = TOOL_INTRO[tool] || '';
  if (tool === 'pdf' || tool === 'zip') {
    s.step = 'collect';
    s.data.items = [];
    s.data.statusMsg = 0;
    const label = tool === 'pdf' ? '✅ اعمل PDF (0)' : '✅ اعمل ZIP (0)';
    const m = await sendText(chatId, intro, kb([
      [{ t: label, d: 'act:done' }],
      [{ t: '🏠 القائمة', d: 'm:menu' }, { t: '❌ إلغاء', d: 'act:cancel' }]
    ]));
    s.data.statusMsg = m && m.message_id;
    return;
  }
  if (tool === 'pass') {
    s.step = 'len';
    await sendText(chatId, intro, kb([
      [{ t: '8', d: 'pw:8:0' }, { t: '12', d: 'pw:12:0' }, { t: '16', d: 'pw:16:0' }],
      [{ t: '20', d: 'pw:20:1' }, { t: '24', d: 'pw:24:1' }, { t: '32', d: 'pw:32:1' }],
      [{ t: '🏠 القائمة', d: 'm:menu' }]
    ]));
    return;
  }
  if (tool === 'calc') {
    s.step = 'calc';
    s.data.expr = '';
    await sendCalc(chatId, null);
    return;
  }
  if (tool === 'b64') {
    s.step = 'mode';
    await sendText(chatId, intro, kb([
      [{ t: '🔒 تشفير', d: 'b64:enc' }, { t: '🔓 فك', d: 'b64:dec' }],
      [{ t: '🏠 القائمة', d: 'm:menu' }]
    ]));
    return;
  }
  if (tool === 'wifi') {
    s.step = 'ssid';
    await sendText(chatId, intro, cancelKb());
    return;
  }
  // أدوات محتاجة ملف أو نص
  const need = {
    comp: 'image', crop: 'image', rot: 'image', stick: 'image',
    audio: 'video', unzip: 'zipfile', qr: 'text', hash: 'text'
  }[tool];
  s.step = need || 'text';
  await sendText(chatId, intro, cancelKb());
}

/* ------------------------------------------------------- آلة حاسبة */
async function sendCalc(chatId, msgId) {
  const s = getSession(chatId);
  const expr = s.data.expr || '';
  const shown = s.data.eq ? s.data.eq : (expr || '0');
  const text = '🧮 <b>آلة حاسبة</b>\n\n<code>' + esc(shown) + '</code>\n\n' +
    'اضغط الأرقام والعمليات، وبعدين <b>=</b> يطلعلك الناتج.';
  const rows = [
    [{ t: '7', d: 'c:7' }, { t: '8', d: 'c:8' }, { t: '9', d: 'c:9' }, { t: '÷', d: 'c:/' }],
    [{ t: '4', d: 'c:4' }, { t: '5', d: 'c:5' }, { t: '6', d: 'c:6' }, { t: '×', d: 'c:*' }],
    [{ t: '1', d: 'c:1' }, { t: '2', d: 'c:2' }, { t: '3', d: 'c:3' }, { t: '−', d: 'c:-' }],
    [{ t: '0', d: 'c:0' }, { t: '.', d: 'c:.' }, { t: '=', d: 'c:=' }, { t: '+', d: 'c:+' }],
    [{ t: '(', d: 'c:(' }, { t: ')', d: 'c:)' }, { t: '^', d: 'c:^' }, { t: 'C', d: 'c:C' }],
    [{ t: '🏠 القائمة', d: 'm:menu' }]
  ];
  if (msgId) await editText(chatId, msgId, text, kb(rows));
  else await sendText(chatId, text, kb(rows));
}

/* ---------------------------------------------------- تنفيذ الأداة */
async function finishCollect(chatId, userId, s) {
  const items = s.data.items || [];
  if (!items.length) {
    await sendText(chatId, 'لسه مبعتليش حاجة 🙂 ابعت الملفات الأول وبعدين اضغط الزرار.', cancelKb());
    return;
  }
  const tool = s.tool;
  await chatAction(chatId, 'upload_document');
  if (tool === 'pdf') {
    const out = tmpPath('.pdf');
    const r = await opImagesToPdf(items, out);
    await sendFile('document', chatId, out, {
      filename: 'SARAB-images-' + dayKey() + '.pdf',
      caption: '✅ <b>ملف PDF جاهز</b>\n📄 عدد الصفحات: ' + r.pages + '\n📦 الحجم: ' + fmtBytes(r.size),
      reply_markup: kb([[{ t: '🏠 القائمة', d: 'm:menu' }]])
    });
    record(userId, 'pdf', r.pages + ' صفحات');
    rmQuiet(out);
  } else {
    const out = tmpPath('.zip');
    const r = opZip(items, out);
    await sendFile('document', chatId, out, {
      filename: 'SARAB-files-' + dayKey() + '.zip',
      caption: '✅ <b>ملف ZIP جاهز</b>\n🗂 عدد الملفات: ' + r.count + '\n📦 الحجم: ' + fmtBytes(r.size),
      reply_markup: kb([[{ t: '🏠 القائمة', d: 'm:menu' }]])
    });
    record(userId, 'zip', r.count + ' ملف');
    rmQuiet(out);
  }
  for (const it of items) rmQuiet(it.path);
  clearSession(userId);
}

async function handleToolFile(chatId, userId, s, msg) {
  const tool = s.tool;
  const f = await grabFile(msg);
  if (!f) {
    await sendText(chatId, 'محتاج ملف 🙂 ابعت الصورة أو الملف نفسه مش نص.', cancelKb());
    return;
  }
  if (tool === 'pdf' || tool === 'zip') {
    if (tool === 'pdf' && !isImageFile(f)) {
      await sendText(chatId, 'ده مش ملف صورة 🤔 ابعت صور بس (JPG أو PNG).');
      rmQuiet(f.path);
      return;
    }
    if ((s.data.items || []).length >= (tool === 'pdf' ? 30 : 20)) {
      await sendText(chatId, 'وصلنا للحد الأقصى. اضغط <b>✅</b> عشان أجهز الملف.', null);
      rmQuiet(f.path);
      return;
    }
    s.data.items.push({ path: f.path, name: f.name });
    const n = s.data.items.length;
    const label = tool === 'pdf' ? '✅ اعمل PDF (' + n + ')' : '✅ اعمل ZIP (' + n + ')';
    const status = tool === 'pdf'
      ? '📥 وصلت <b>' + n + '</b> صورة. ابعت كمان أو اضغط <b>✅</b> لما تخلص.'
      : '📥 وصل <b>' + n + '</b> ملف. ابعت كمان أو اضغط <b>✅</b> لما تخلص.';
    const keyboard = kb([[{ t: label, d: 'act:done' }], [{ t: '🏠 القائمة', d: 'm:menu' }, { t: '❌ إلغاء', d: 'act:cancel' }]]);
    if (s.data.statusMsg) await editText(chatId, s.data.statusMsg, status, keyboard);
    else { const m = await sendText(chatId, status, keyboard); s.data.statusMsg = m && m.message_id; }
    return;
  }

  if (tool === 'unzip') {
    if (sniffType(f.path) !== 'zip') {
      await sendText(chatId, 'ده مش ملف ZIP 🤔 ابعت الملف اللي آخره .zip.', cancelKb());
      rmQuiet(f.path);
      return;
    }
    await chatAction(chatId, 'upload_document');
    const dir = mkTmpDir();
    const files = opUnzip(f.path, dir);
    rmQuiet(f.path);
    if (!files.length) { await sendText(chatId, 'الملف فاضي، مفيش حاجة جواه.'); clearSession(userId); return; }
    await sendText(chatId, '✅ <b>فكيت الضغط</b>\n🗂 عدد الملفات: ' + files.length + (files.length > 10 ? '\nهبعتلك أول 10 والباقي موجود.' : ''));
    const send = files.slice(0, 10);
    for (const file of send) {
      try { await sendFile('document', chatId, file.path, { filename: file.name, caption: '📄 ' + esc(file.name) + ' • ' + fmtBytes(file.size) }); }
      catch (e) { await sendText(chatId, '⚠️ مش قادر أبعت <b>' + esc(file.name) + '</b> (' + esc(e.message) + ')'); }
    }
    record(userId, 'unzip', files.length + ' ملف');
    rmDirQuiet(dir);
    clearSession(userId);
    await sendText(chatId, 'تحب تعمل حاجة تانية؟', mainMenuKb(isOwner(userId)));
    return;
  }

  if (tool === 'comp') {
    await chatAction(chatId, 'upload_photo');
    const out = await opCompress(f.path);
    const before = statSize(f.path), after = statSize(out);
    const pct = before > 0 ? Math.max(0, Math.round((1 - after / before) * 100)) : 0;
    await sendFile('document', chatId, out, {
      filename: 'SARAB-compressed' + path.extname(out),
      caption: '✅ <b>تم الضغط</b>\n📦 قبل: ' + fmtBytes(before) + '\n📦 بعد: ' + fmtBytes(after) + (pct > 0 ? '\n📉 قلّت ' + pct + '%' : '')
    });
    record(userId, 'comp', pct + '%');
    rmQuiet(f.path); rmQuiet(out);
    await sendText(chatId, 'ابعت صورة تانية لو عايز، أو ارجع للقائمة.', kb([[{ t: '🏠 القائمة', d: 'm:menu' }]]));
    return;
  }

  if (tool === 'crop') {
    s.data.src = f.path;
    s.step = 'ratio';
    await sendText(chatId, 'اختار الشكل اللي عايزه:', kb([
      [{ t: '⬛ مربع 1:1', d: 'crop:1:1' }],
      [{ t: '📱 طولي 4:5', d: 'crop:4:5' }],
      [{ t: '🖥 عرضي 16:9', d: 'crop:16:9' }],
      [{ t: '🏠 القائمة', d: 'm:menu' }, { t: '❌ إلغاء', d: 'act:cancel' }]
    ]));
    return;
  }

  if (tool === 'rot') {
    s.data.src = f.path;
    s.step = 'angle';
    await sendText(chatId, 'اختار اتجاه الدوران:', kb([
      [{ t: '↻ 90°', d: 'rot:90' }, { t: '↺ 90°', d: 'rot:270' }, { t: '180°', d: 'rot:180' }],
      [{ t: '🏠 القائمة', d: 'm:menu' }, { t: '❌ إلغاء', d: 'act:cancel' }]
    ]));
    return;
  }

  if (tool === 'stick') {
    await chatAction(chatId, 'choose_sticker');
    const out = await opSticker(f.path);
    await sendFile('sticker', chatId, out, { filename: 'sarab-sticker.webp' });
    record(userId, 'stick', 'ستيكر');
    rmQuiet(f.path); rmQuiet(out);
    await sendText(chatId, 'ابعت صورة تانية لو عايز ستيكر جديد.', kb([[{ t: '🏠 القائمة', d: 'm:menu' }]]));
    return;
  }

  if (tool === 'audio') {
    await chatAction(chatId, 'record_audio');
    const out = await opVideoToAudio(f.path);
    const size = statSize(out);
    if (!size) throw new Error('مفيش صوت في الملف ده');
    await sendFile('audio', chatId, out, { filename: 'SARAB-audio.mp3', title: 'SARAB audio' });
    record(userId, 'audio', fmtBytes(size));
    rmQuiet(f.path); rmQuiet(out);
    await sendText(chatId, 'ابعت فيديو تاني لو محتاج.', kb([[{ t: '🏠 القائمة', d: 'm:menu' }]]));
    return;
  }
}

async function handleToolText(chatId, userId, s, text) {
  const tool = s.tool;
  if (tool === 'qr') {
    const t = String(text || '').trim();
    if (t.length < 1) { await sendText(chatId, 'ابعت اللينك أو النص اللي عايزه في QR.'); return; }
    const png = QR.toPng(t, { scale: 9 });
    const p = tmpPath('.png');
    fs.writeFileSync(p, png);
    await sendFile('photo', chatId, p, { filename: 'SARAB-QR.png', caption: '✅ <b>الـ QR جاهز</b>\n' + esc(t.slice(0, 200)) });
    record(userId, 'qr', t.slice(0, 40));
    rmQuiet(p);
    clearSession(userId);
    await sendText(chatId, 'تحب تعمل QR تاني؟', kb([[{ t: '🔗 QR جديد', d: 't:qr' }], [{ t: '🏠 القائمة', d: 'm:menu' }]]));
    return;
  }
  if (tool === 'hash') {
    const t = String(text || '');
    if (!t.trim()) { await sendText(chatId, 'ابعت النص اللي عايز هاش ليه.'); return; }
    const h = opHash(t);
    await sendText(chatId, '✅ <b>الهاش جاهز</b>\n\n<b>MD5</b>\n<code>' + h.md5 + '</code>\n\n<b>SHA1</b>\n<code>' + h.sha1 + '</code>\n\n<b>SHA256</b>\n<code>' + h.sha256 + '</code>', kb([[{ t: '🏠 القائمة', d: 'm:menu' }]]));
    record(userId, 'hash', t.length + ' حرف');
    clearSession(userId);
    return;
  }
  if (tool === 'b64') {
    if (s.data.mode === 'dec') {
      const buf = opBase64Decode(String(text || ''));
      const asText = buf.toString('utf8');
      const printable = !/[\u0000-\u0008\u000E-\u001F]/.test(asText);
      if (printable && buf.length < 3500) {
        await sendText(chatId, '✅ <b>النص بعد الفك</b>\n\n<code>' + esc(asText) + '</code>', kb([[{ t: '🏠 القائمة', d: 'm:menu' }]]));
      } else {
        const p = tmpPath('.bin');
        fs.writeFileSync(p, buf);
        await sendFile('document', chatId, p, { filename: 'SARAB-decoded.bin', caption: '✅ اتفك، الملف في المرفق (' + fmtBytes(buf.length) + ')' });
        rmQuiet(p);
      }
    } else {
      const out = opBase64Encode(String(text || ''));
      await sendText(chatId, '✅ <b>الناتج</b>\n\n<code>' + esc(out) + '</code>', kb([[{ t: '🏠 القائمة', d: 'm:menu' }]]));
    }
    record(userId, 'b64', s.data.mode === 'dec' ? 'فك' : 'تشفير');
    clearSession(userId);
    return;
  }
  if (tool === 'calc') {
    const r = opCalc(text);
    await sendText(chatId, '🧮 <code>' + esc(normalizeExpr(text)) + '</code> = <b>' + esc(r.text) + '</b>', kb([[{ t: '🧮 حسبة تانية', d: 't:calc' }], [{ t: '🏠 القائمة', d: 'm:menu' }]]));
    record(userId, 'calc', r.text);
    clearSession(userId);
    return;
  }
  if (tool === 'wifi') {
    if (s.step === 'ssid') {
      const ssid = String(text || '').trim();
      if (!ssid) { await sendText(chatId, 'اكتب اسم الشبكة (الاسم اللي بيظهر في الموبايل).'); return; }
      s.data.ssid = ssid.slice(0, 64);
      s.step = 'pass';
      await sendText(chatId, 'تمام 👍 دلوقتي ابعت <b>باسورد الشبكة</b>.\nلو الشبكة مفتوحة من غير باسورد اضغط الزرار.', kb([
        [{ t: '🔓 شبكة مفتوحة', d: 'wifi:open' }],
        [{ t: '❌ إلغاء', d: 'act:cancel' }]
      ]));
      return;
    }
    if (s.step === 'pass') {
      s.data.pass = String(text || '').slice(0, 64);
      s.step = 'enc';
      await sendText(chatId, 'اختار نوع الحماية:', kb([
        [{ t: '🔐 WPA/WPA2', d: 'wifi:WPA' }, { t: '🔓 مفتوحة', d: 'wifi:none' }],
        [{ t: '❌ إلغاء', d: 'act:cancel' }]
      ]));
      return;
    }
  }
}

function wifiQrPayload(ssid, pass, enc) {
  const e = (s) => String(s || '').replace(/([\\;,:"])/g, '\\$1');
  if (!enc || enc === 'nopass') return 'WIFI:T:nopass;S:' + e(ssid) + ';;';
  return 'WIFI:T:' + enc + ';S:' + e(ssid) + ';P:' + e(pass) + ';;';
}

async function sendWifiQr(chatId, userId, s, enc) {
  const payload = wifiQrPayload(s.data.ssid, s.data.pass, enc);
  const png = QR.toPng(payload, { scale: 9 });
  const p = tmpPath('.png');
  fs.writeFileSync(p, png);
  await sendFile('photo', chatId, p, { filename: 'SARAB-WiFi-QR.png', caption: '✅ <b>QR الواي فاي جاهز</b>\n📶 الشبكة: ' + esc(s.data.ssid) });
  record(userId, 'wifi', s.data.ssid);
  rmQuiet(p);
  clearSession(userId);
  await sendText(chatId, 'خلي أي حد يفتح الكاميرا ويصور الكود وهيتوصل بالشبكة على طول.', kb([[{ t: '🏠 القائمة', d: 'm:menu' }]]));
}

/* ------------------------------------------------------ الرسائل */
async function onMessage(msg) {
  const chatId = msg.chat.id;
  const from = msg.from || {};
  const userId = from.id;
  touchUser(from);
  const u = state.users[String(userId)];
  if (u && u.banned) return;

  // الاشتراك الإجباري: لازم يكون عضو في القناة والجروب (المالك معفي)
  if (!(await checkSub(userId))) {
    await sendSubGate(chatId);
    return;
  }

  const text = (msg.text || '').trim();

  if (text === '/start' || text === '/menu' || text === '/help') {
    clearSession(userId);
    if (!state.ownerId) { await askOwnerClaim(chatId, userId); return; }
    await sendText(chatId, menuText(), mainMenuKb(isOwner(userId)));
    return;
  }
  if (text.startsWith('/')) {
    await sendText(chatId, 'استخدم الزراير تحت 👇', mainMenuKb(isOwner(userId)));
    return;
  }
  if (rateLimited(userId)) {
    await sendText(chatId, '⏳ استنى شوية كده، بعمل حاجات كتير في وقت واحد.');
    return;
  }

  const s = getSession(userId);
  if (!s.tool) {
    await sendText(chatId, 'اختار أداة من القائمة 👇', mainMenuKb(isOwner(userId)));
    return;
  }
  if (s.tool === 'calc' && text) { await handleToolText(chatId, userId, s, text); return; }
  if (s.tool === 'wifi' && text) { await handleToolText(chatId, userId, s, text); return; }
  if ((s.tool === 'qr' || s.tool === 'hash' || s.tool === 'b64') && text) {
    await handleToolText(chatId, userId, s, text);
    return;
  }
  if (msg.text && (s.tool === 'pdf' || s.tool === 'zip')) {
    await sendText(chatId, 'ابعت الصور/الملفات، ولما تخلص اضغط <b>✅</b>.');
    return;
  }
  const hasFile = !!(msg.photo || msg.document || msg.video || msg.audio || msg.voice || msg.animation || msg.video_note);
  if (hasFile) { await handleToolFile(chatId, userId, s, msg); return; }
  await sendText(chatId, 'محتاج ملف أو نص للأداة دي 🙂', cancelKb());
}

async function askOwnerClaim(chatId, userId) {
  state.ownerClaimAsked = true;
  saveState();
  await sendText(chatId, 'أهلاً بيك 👋\nانت صاحب البوت؟', kb([
    [{ t: '✅ أيوه أنا المالك', d: 'own:yes' }, { t: '👤 لأ', d: 'own:no' }]
  ]));
}

/* ------------------------------------------------------ الأزرار */
async function onCallback(cb) {
  const chatId = cb.message ? cb.message.chat.id : (cb.from ? cb.from.id : 0);
  const userId = cb.from.id;
  const msgId = cb.message ? cb.message.message_id : 0;
  const data = String(cb.data || '');
  touchUser(cb.from);
  const u = state.users[String(userId)];
  if (u && u.banned) { await answerCb(cb.id, 'مش متاح'); return; }

  if (data !== 'sub:check' && !data.startsWith('own:') && !(await checkSub(userId))) {
    await answerCb(cb.id, '');
    await sendSubGate(chatId);
    return;
  }

  if (data === 'sub:check') {
    subCache.delete(String(userId));
    await answerCb(cb.id, 'بتأكد...');
    const ok = await checkSub(userId);
    if (ok) {
      await editText(chatId, msgId, '✅ تمام، شفتك مشترك.', null);
      await resumePrompt(chatId, userId);
    } else {
      await sendText(chatId, 'لسه مش لاقيك مشترك في القناة والجروب 😅\nاشترك فيهم الأول، وبعدين دوس «تحققت» ✅', subKb());
    }
    return;
  }

  if (data.startsWith('own:')) {
    if (data === 'own:yes') {
      state.ownerId = userId;
      saveState();
      await answerCb(cb.id, 'تم ✅');
      await editText(chatId, msgId, 'تم ✅ البوت بقى تحت إيدك.', null);
      await sendText(chatId, menuText(), mainMenuKb(true));
    } else {
      await answerCb(cb.id, '');
      await editText(chatId, msgId, 'أهلاً بيك 👋', null);
      await sendText(chatId, menuText(), mainMenuKb(false));
    }
    return;
  }

  if (data.startsWith('m:')) {
    clearSession(userId);
    await answerCb(cb.id, '');
    await editText(chatId, msgId, menuText(), mainMenuKb(isOwner(userId)));
    return;
  }
  if (data === 'act:cancel') {
    const s = getSession(userId);
    for (const it of (s.data && s.data.items) || []) rmQuiet(it.path);
    if (s.data && s.data.src) rmQuiet(s.data.src);
    clearSession(userId);
    await answerCb(cb.id, 'اتلغى');
    await editText(chatId, msgId, 'تمام، اتلغى ✅', null);
    await sendText(chatId, menuText(), mainMenuKb(isOwner(userId)));
    return;
  }
  if (data === 'act:done') {
    const s = getSession(userId);
    await answerCb(cb.id, 'بجهز الملف...');
    try { await finishCollect(chatId, userId, s); }
    catch (e) { recordError(userId, 'done', e); await sendText(chatId, '⚠️ حصلت مشكلة: ' + esc(e.message), kb([[{ t: '🏠 القائمة', d: 'm:menu' }]])); }
    return;
  }

  if (data.startsWith('t:')) {
    const tool = data.slice(2);
    if (!TOOLS[tool]) { await answerCb(cb.id, ''); return; }
    await answerCb(cb.id, '');
    await sendToolIntro(chatId, tool);
    return;
  }

  if (data.startsWith('h:')) {
    const topic = data.slice(2);
    await answerCb(cb.id, '');
    if (topic === 'menu' || !topic) {
      await editText(chatId, msgId, helpText(null), helpMenuKb());
    } else {
      await editText(chatId, msgId, helpText(topic), kb([
        [{ t: '▶️ افتح الأداة', d: 't:' + (topic === 'zip' ? 'zip' : topic) }],
        [{ t: '🔙 المساعدة', d: 'h:menu' }, { t: '🏠 القائمة', d: 'm:menu' }]
      ]));
    }
    return;
  }

  if (data.startsWith('pw:')) {
    const parts = data.split(':');
    const len = parseInt(parts[1], 10) || 12;
    const sym = parts[2] === '1';
    const pw = opPassword(len, sym);
    record(userId, 'pass', len + (sym ? ' مع رموز' : ''));
    await answerCb(cb.id, 'تم');
    await sendText(chatId, '🔐 <b>الباسورد بتاعك</b>\n\n<code>' + esc(pw) + '</code>\n\nاضغط على الباسورد عشان تنسخه.', kb([
      [{ t: '🔄 باسورد تاني', d: 'pw:' + len + ':' + (sym ? 1 : 0) }, { t: '🔢 طول تاني', d: 't:pass' }],
      [{ t: '🏠 القائمة', d: 'm:menu' }]
    ]));
    clearSession(userId);
    return;
  }

  if (data.startsWith('b64:')) {
    const s = getSession(userId);
    s.tool = 'b64';
    s.data.mode = data.slice(4);
    s.step = 'text';
    await answerCb(cb.id, '');
    await sendText(chatId, s.data.mode === 'dec' ? 'ابعتلي كود الـ Base64 اللي عايز تفكه.' : 'ابعتلي النص اللي عايز تحوله Base64.', cancelKb());
    return;
  }

  if (data.startsWith('c:')) {
    const s = getSession(userId);
    if (s.tool !== 'calc') { await answerCb(cb.id, ''); return; }
    const key = data.slice(2);
    if (key === 'C') { s.data.expr = ''; s.data.eq = ''; await answerCb(cb.id, ''); await sendCalc(chatId, msgId); return; }
    if (key === '=') {
      try {
        const orig = s.data.expr || '0';
        const r = opCalc(orig);
        record(userId, 'calc', r.text);
        s.data.eq = orig + ' = ' + r.text;
        s.data.expr = r.text;
        await answerCb(cb.id, '=');
        await sendCalc(chatId, msgId);
      } catch (e) {
        await answerCb(cb.id, e.message.slice(0, 60));
      }
      return;
    }
    s.data.expr = (s.data.expr || '') + key;
    s.data.eq = '';
    await answerCb(cb.id, '');
    await sendCalc(chatId, msgId);
    return;
  }

  if (data.startsWith('crop:')) {
    const s = getSession(userId);
    if (!s.data.src) { await answerCb(cb.id, 'ابعت الصورة الأول'); return; }
    const ratio = data.split(':').slice(1).join(':');
    await answerCb(cb.id, 'بقص الصورة...');
    try {
      await chatAction(chatId, 'upload_photo');
      const out = await opCrop(s.data.src, ratio);
      await sendFile('document', chatId, out, { filename: 'SARAB-crop-' + ratio.replace(':', '-') + '.jpg', caption: '✅ <b>تم القص</b> (' + ratio + ')' });
      record(userId, 'crop', ratio);
      rmQuiet(out); rmQuiet(s.data.src);
      clearSession(userId);
      await sendText(chatId, 'تحب تعمل حاجة تانية؟', mainMenuKb(isOwner(userId)));
    } catch (e) {
      recordError(userId, 'crop', e);
      await sendText(chatId, '⚠️ مش قادر أقص الصورة: ' + esc(e.message));
    }
    return;
  }

  if (data.startsWith('rot:')) {
    const s = getSession(userId);
    if (!s.data.src) { await answerCb(cb.id, 'ابعت الصورة الأول'); return; }
    const deg = parseInt(data.slice(4), 10);
    await answerCb(cb.id, 'بدور الصورة...');
    try {
      await chatAction(chatId, 'upload_photo');
      const out = await opRotate(s.data.src, deg);
      await sendFile('document', chatId, out, { filename: 'SARAB-rotated.jpg', caption: '✅ <b>اتدورت ' + deg + '°</b>' });
      record(userId, 'rot', deg + '°');
      rmQuiet(out); rmQuiet(s.data.src);
      clearSession(userId);
      await sendText(chatId, 'تحب تعمل حاجة تانية؟', mainMenuKb(isOwner(userId)));
    } catch (e) {
      recordError(userId, 'rot', e);
      await sendText(chatId, '⚠️ مش قادر أدور الصورة: ' + esc(e.message));
    }
    return;
  }

  if (data.startsWith('wifi:')) {
    const s = getSession(userId);
    if (s.tool !== 'wifi') { await answerCb(cb.id, ''); return; }
    const v = data.slice(5);
    if (v === 'open') {
      s.data.pass = '';
      await answerCb(cb.id, '');
      await sendWifiQr(chatId, userId, s, 'nopass');
      return;
    }
    await answerCb(cb.id, '');
    await sendWifiQr(chatId, userId, s, v === 'none' ? 'nopass' : 'WPA');
    return;
  }

  if (data.startsWith('o:')) {
    if (!isOwner(userId)) { await answerCb(cb.id, ''); await sendText(chatId, menuText(), mainMenuKb(false)); return; }
    await onOwnerCallback(cb, data.slice(2), chatId, msgId);
    return;
  }
  await answerCb(cb.id, '');
}
/* ============================================================
   لوحة التحكم (للمالك فقط)
   ============================================================ */

function panelText() {
  const totalUsers = Object.keys(state.users).length;
  const today = dayKey();
  const s = state.summary.day === today ? state.summary : { actions: 0, errors: 0, tools: {} };
  const media = ffmpegPath || state.ffmpegPath ? 'متاح ✅' : 'مش متاح ⚠️';
  const up = fmtDur(Date.now() - state.startedAt);
  return [
    '👑 <b>لوحة التحكم</b>',
    '',
    '👥 المستخدمين: <b>' + totalUsers + '</b>',
    '⚡ عمليات النهاردة: <b>' + (s.actions || 0) + '</b>',
    '📊 إجمالي العمليات: <b>' + (state.totalActions || 0) + '</b>',
    '⚠️ أخطاء النهاردة: <b>' + (s.errors || 0) + '</b>',
    '⏱ البوت شغال من: <b>' + up + '</b>',
    '🎬 محرك الميديا: <b>' + media + '</b>',
    '📡 البث المباشر: <b>' + (state.feed ? 'شغال' : 'واقف') + '</b>'
  ].join('\n');
}

function panelKb() {
  return kb([
    [{ t: '👥 المستخدمين', d: 'o:users:0' }, { t: '🕘 آخر الحركات', d: 'o:acts' }],
    [{ t: '⚠️ الأخطاء', d: 'o:errs' }, { t: '📊 الأدوات', d: 'o:tools' }],
    [{ t: (state.feed ? '📡 وقف البث' : '📡 شغل البث'), d: 'o:feed' }],
    [{ t: '📣 رسالة للكل', d: 'o:bc' }],
    [{ t: '🔄 تحديث', d: 'o:panel' }, { t: '🏠 القائمة', d: 'm:menu' }]
  ]);
}

function usersPage(page) {
  const list = Object.values(state.users).sort((a, b) => (b.last || 0) - (a.last || 0));
  const per = 8;
  const pages = Math.max(1, Math.ceil(list.length / per));
  const p = Math.min(Math.max(0, page || 0), pages - 1);
  const slice = list.slice(p * per, p * per + per);
  const lines = ['👥 <b>المستخدمين</b> (' + list.length + ')', ''];
  if (!slice.length) lines.push('مفيش مستخدمين لسه.');
  for (const u of slice) {
    lines.push('<b>' + esc(u.name || 'مستخدم') + '</b>' + (u.username ? ' @' + esc(u.username) : '') + (u.banned ? ' 🚫' : ''));
    lines.push('   🆔 <code>' + u.id + '</code> • أول: ' + stamp(u.first) + ' • آخر: ' + stamp(u.last) + ' • ' + (u.n || 0) + ' عملية');
  }
  const nav = [];
  const row = [];
  if (p > 0) row.push({ t: '⬅️ السابق', d: 'o:users:' + (p - 1) });
  if (p < pages - 1) row.push({ t: 'التالي ➡️', d: 'o:users:' + (p + 1) });
  if (row.length) nav.push(row);
  nav.push([{ t: '🔙 رجوع', d: 'o:panel' }]);
  return { text: lines.join('\n'), keyboard: kb(nav) };
}

function userDetail(id) {
  const u = state.users[String(id)];
  if (!u) return { text: 'المستخدم مش موجود.', keyboard: kb([[{ t: '🔙 رجوع', d: 'o:users:0' }]]) };
  const tools = Object.keys(u.tools || {}).sort((a, b) => u.tools[b] - u.tools[a]).slice(0, 8)
    .map(t => '   • ' + (TOOLS[t] ? TOOLS[t].icon + ' ' + TOOLS[t].name : t) + ': ' + u.tools[t]).join('\n');
  const text = [
    '👤 <b>' + esc(u.name || 'مستخدم') + '</b>' + (u.username ? ' @' + esc(u.username) : ''),
    '🆔 <code>' + u.id + '</code>',
    '📅 أول استخدام: ' + stamp(u.first),
    '🕐 آخر استخدام: ' + stamp(u.last),
    '⚡ عدد العمليات: ' + (u.n || 0),
    u.banned ? '🚫 <b>محظور</b>' : '✅ مش محظور',
    tools ? '\n<b>أكتر الأدوات:</b>\n' + tools : ''
  ].join('\n');
  return {
    text,
    keyboard: kb([
      [{ t: u.banned ? '✅ فك الحظر' : '🚫 حظر', d: 'o:ban:' + u.id }],
      [{ t: '🔙 المستخدمين', d: 'o:users:0' }, { t: '🏠 اللوحة', d: 'o:panel' }]
    ])
  };
}

function actionsText() {
  const acts = state.actions.slice(-15).reverse();
  const lines = ['🕘 <b>آخر الحركات</b>', ''];
  if (!acts.length) lines.push('مفيش حركات لسه.');
  for (const a of acts) {
    const u = state.users[String(a.uid)];
    const who = u ? (u.name || 'مستخدم') : String(a.uid);
    const tool = TOOLS[a.tool] ? TOOLS[a.tool].icon + ' ' + TOOLS[a.tool].name : (a.tool || '—');
    lines.push('• ' + stamp(a.ts) + ' — ' + esc(who) + ' — ' + esc(tool) + (a.note ? ' (' + esc(a.note) + ')' : ''));
  }
  return { text: lines.join('\n'), keyboard: kb([[{ t: '🔄 تحديث', d: 'o:acts' }], [{ t: '🔙 رجوع', d: 'o:panel' }]]) };
}

function errorsText() {
  const errs = state.errors.slice(-10).reverse();
  const lines = ['⚠️ <b>آخر الأخطاء</b>', ''];
  if (!errs.length) lines.push('مفيش أخطاء 🎉');
  for (const e of errs) {
    lines.push('• ' + stamp(e.ts) + ' — <code>' + esc(e.where) + '</code>\n   ' + esc(e.msg));
  }
  return { text: lines.join('\n'), keyboard: kb([[{ t: '🔄 تحديث', d: 'o:errs' }], [{ t: '🔙 رجوع', d: 'o:panel' }]]) };
}

function toolsStatsText() {
  const today = dayKey();
  const s = state.summary.day === today ? state.summary : { tools: {} };
  const entries = Object.entries(s.tools || {}).sort((a, b) => b[1] - a[1]);
  const all = {};
  for (const u of Object.values(state.users)) for (const [k, v] of Object.entries(u.tools || {})) all[k] = (all[k] || 0) + v;
  const lines = ['📊 <b>استخدام الأدوات</b>', '', '<b>النهاردة:</b>'];
  if (!entries.length) lines.push('مفيش استخدام لسه.');
  for (const [k, v] of entries) lines.push('• ' + (TOOLS[k] ? TOOLS[k].icon + ' ' + TOOLS[k].name : k) + ': ' + v);
  lines.push('', '<b>الإجمالي:</b>');
  for (const [k, v] of Object.entries(all).sort((a, b) => b[1] - a[1])) lines.push('• ' + (TOOLS[k] ? TOOLS[k].icon + ' ' + TOOLS[k].name : k) + ': ' + v);
  return { text: lines.join('\n'), keyboard: kb([[{ t: '🔙 رجوع', d: 'o:panel' }]]) };
}

async function onOwnerCallback(cb, sub, chatId, msgId) {
  const parts = sub.split(':');
  const head = parts[0];
  await answerCb(cb.id, '');
  if (head === 'panel') { await editText(chatId, msgId, panelText(), panelKb()); return; }
  if (head === 'users') { const v = usersPage(parseInt(parts[1], 10) || 0); await editText(chatId, msgId, v.text, v.keyboard); return; }
  if (head === 'user') { const v = userDetail(parts[1]); await editText(chatId, msgId, v.text, v.keyboard); return; }
  if (head === 'acts') { const v = actionsText(); await editText(chatId, msgId, v.text, v.keyboard); return; }
  if (head === 'errs') { const v = errorsText(); await editText(chatId, msgId, v.text, v.keyboard); return; }
  if (head === 'tools') { const v = toolsStatsText(); await editText(chatId, msgId, v.text, v.keyboard); return; }
  if (head === 'feed') {
    state.feed = !state.feed;
    saveState();
    await editText(chatId, msgId, panelText(), panelKb());
    return;
  }
  if (head === 'ban') {
    const u = state.users[String(parts[1])];
    if (u) { u.banned = !u.banned; saveState(); }
    const v = userDetail(parts[1]);
    await editText(chatId, msgId, v.text, v.keyboard);
    return;
  }
  if (head === 'bc') {
    const s = getSession(cb.from.id);
    s.tool = 'owner';
    s.step = 'bc';
    s.data = {};
    await editText(chatId, msgId, '📣 اكتب الرسالة اللي عايز تبعتها لكل المستخدمين، وأنا هعرضها عليك قبل الإرسال.', kb([[{ t: '🔙 رجوع', d: 'o:panel' }]]));
    return;
  }
  if (head === 'bcsend') {
    const s = getSession(cb.from.id);
    const text = s.data && s.data.bcText;
    if (!text) { await editText(chatId, msgId, 'مفيش رسالة.', panelKb()); return; }
    clearSession(cb.from.id);
    const ids = Object.values(state.users).filter(u => !u.banned).map(u => u.id);
    let ok = 0, fail = 0;
    await editText(chatId, msgId, '⏳ ببعت لـ ' + ids.length + ' مستخدم...', null);
    for (const id of ids) {
      try { await sendText(id, esc(text), null); ok++; } catch (e) { fail++; }
      await sleep(60);
    }
    await sendText(chatId, '✅ تم الإرسال\nوصلت لـ ' + ok + (fail ? '\nفشلت مع ' + fail : ''), panelKb());
    return;
  }
  if (head === 'bccancel') {
    clearSession(cb.from.id);
    await editText(chatId, msgId, panelText(), panelKb());
    return;
  }
}

async function handleOwnerText(chatId, userId, s, text) {
  if (s.step === 'bc') {
    s.data.bcText = String(text || '').slice(0, 3000);
    const n = Object.values(state.users).filter(u => !u.banned).length;
    await sendText(chatId, '📣 <b>هتبعت الرسالة دي لـ ' + n + ' مستخدم:</b>\n\n' + esc(s.data.bcText), kb([
      [{ t: '✅ ابعت', d: 'o:bcsend' }, { t: '❌ إلغاء', d: 'o:bccancel' }]
    ]));
    return;
  }
  clearSession(userId);
  await sendText(chatId, panelText(), panelKb());
}

/* ---------------------------------------------------- الملخص اليومي */
function summaryFor(day) {
  const pick = (state.summary && state.summary.day === day) ? state.summary : (state.prevSummary && state.prevSummary.day === day ? state.prevSummary : null);
  return pick || { day, actions: 0, errors: 0, tools: {}, users: 0 };
}

function dailySummaryText(day) {
  const s = summaryFor(day);
  const entries = Object.entries(s.tools || {}).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const lines = [
    '☀️ <b>ملخص يوم ' + day + '</b>',
    '',
    '⚡ العمليات: <b>' + (s.actions || 0) + '</b>',
    '👥 إجمالي المستخدمين: <b>' + Object.keys(state.users).length + '</b>',
    '⚠️ الأخطاء: <b>' + (s.errors || 0) + '</b>'
  ];
  if (entries.length) {
    lines.push('', '<b>أكتر الأدوات استخداماً:</b>');
    for (const [k, v] of entries) lines.push('• ' + (TOOLS[k] ? TOOLS[k].icon + ' ' + TOOLS[k].name : k) + ': ' + v);
  } else {
    lines.push('', 'مفيش استخدام امبارح.');
  }
  return lines.join('\n');
}

async function sendDailySummary() {
  if (!state.ownerId) return;
  const yesterday = dayKey(new Date(Date.now() - 24 * 3600 * 1000));
  state.lastSummaryDay = yesterday;
  saveState();
  try {
    await sendText(state.ownerId, dailySummaryText(yesterday), kb([[{ t: '👑 لوحة التحكم', d: 'o:panel' }]]));
  } catch (e) {
    console.log('[summary] failed: ' + e.message);
  }
}
/* ============================================================
   التشغيل: الاتصال بتليجرام والحلقة الرئيسية
   ============================================================ */

if (process.env.OWNER_ID && /^\d+$/.test(process.env.OWNER_ID.trim())) {
  const oid = Number(process.env.OWNER_ID.trim());
  if (state.ownerId !== oid) { state.ownerId = oid; saveState(); }
}

function cleanTmp() {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(TMP_DIR)) {
      const p = path.join(TMP_DIR, f);
      try {
        const st = fs.statSync(p);
        if (now - st.mtimeMs > 3 * 3600 * 1000) {
          if (st.isDirectory()) fs.rmSync(p, { recursive: true, force: true });
          else fs.unlinkSync(p);
        }
      } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
}

let me = null;
let polling = true;

async function setupBot() {
  try {
    me = await api('getMe', {});
  } catch (e) {
    if (e.code === 401) {
      bootFail([
        '❌ التوكن مرفوض من تليجرام (401).',
        'يعني التوكن غلط أو اتغير. هات التوكن الحالي من BotFather وحطه في TG_TOKEN.'
      ]);
    }
    if (e.code === 404) {
      bootFail([
        '❌ تليجرام مش لاقي البوت بالتوكن ده (404).',
        'اتأكد إن التوكن مظبوط وجديد من BotFather.'
      ]);
    }
    bootFail(['❌ مش قادر أوصل لتليجرام: ' + e.message, 'اتأكد إن السيرفر عنده إنترنت وجرب تاني.']);
  }
  console.log('✅ البوت شغال: @' + (me.username || me.first_name));
  const about = 'أدوات يومية سريعة: صور لـ PDF، ضغط وقص الصور، ستيكر، ZIP، QR، فيديو لصوت، باسورد، حاسبة، هاش وBase64. كل أداة بخطوات بسيطة.';
  try { await api('setMyDescription', { description: about }); } catch (e) { /* ignore */ }
  try { await api('setMyShortDescription', { short_description: 'أدوات يومية سريعة — صور، PDF، ZIP، QR وأكتر.' }); } catch (e) { /* ignore */ }
}

async function dispatchUpdate(u) {
  // البوت ده للخاص بس. أي رسالة أو زرار جاي من جروب/سوبر جروب/قناة يتجاهل خالص:
  // مفيش رد، مفيش منيو، مفيش بوابة اشتراك، مفيش أزرار. (طلب مينا، 17 ديسمبر)
  const _chat = (u.message && u.message.chat) || (u.callback_query && u.callback_query.message && u.callback_query.message.chat) || null;
  if (_chat && _chat.type && _chat.type !== 'private') return;
  if (u.message) {
    const chatId = u.message.chat.id;
    const userId = u.message.from ? u.message.from.id : 0;
    await enqueueUser(userId, async () => {
      try {
        const s = getSession(userId);
        if (s.tool === 'owner' && isOwner(userId) && u.message.text) {
          await handleOwnerText(chatId, userId, s, u.message.text);
          return;
        }
        await onMessage(u.message);
      } catch (e) {
        recordError(userId, 'message', e);
        try {
          await sendText(chatId, '⚠️ حصلت مشكلة: ' + esc(e.message) + '\nجرب تاني أو ابعت حاجة تانية.', kb([[{ t: '🏠 القائمة', d: 'm:menu' }]]));
        } catch (e2) { /* ignore */ }
      }
    });
    return;
  }
  if (u.callback_query) {
    const userId = u.callback_query.from ? u.callback_query.from.id : 0;
    await enqueueUser(userId, async () => {
      try {
        await onCallback(u.callback_query);
      } catch (e) {
        recordError(userId, 'callback', e);
        try { await answerCb(u.callback_query.id, 'حصلت مشكلة، جرب تاني'); } catch (e2) { /* ignore */ }
      }
    });
    return;
  }
}

async function pollLoop() {
  let offset = 0;
  let errors = 0;
  while (polling) {
    try {
      const updates = await api('getUpdates', {
        offset, timeout: 50,
        allowed_updates: ['message', 'callback_query']
      });
      errors = 0;
      for (const u of updates || []) {
        offset = u.update_id + 1;
        dispatchUpdate(u).catch(e => console.log('[dispatch] ' + e.message));
      }
    } catch (e) {
      errors++;
      if (e.code === 409) {
        console.log('[poll] نسخة تانية من البوت شغالة (409) — هستنى');
        await sleep(5000);
      } else if (e.code === 401) {
        bootFail(['❌ تليجرام رفض التوكن أثناء التشغيل (401).', 'اتأكد من التوكن في TG_TOKEN.']);
      } else {
        console.log('[poll] ' + e.message);
        await sleep(Math.min(30000, 1000 * errors));
      }
    }
  }
}

function startTimers() {
  // ملخص يومي الساعة 9 الصبح
  const timer = setInterval(() => {
    const c = clockParts();
    const yesterday = dayKey(new Date(Date.now() - 24 * 3600 * 1000));
    if (c.hour === 9 && c.minute < 5 && state.lastSummaryDay !== yesterday) {
      sendDailySummary().catch(() => {});
    }
  }, 60 * 1000);
  if (timer.unref) timer.unref();

  const saver = setInterval(() => flushState(), 60 * 1000);
  if (saver.unref) saver.unref();

  const cleaner = setInterval(() => cleanTmp(), 60 * 60 * 1000);
  if (cleaner.unref) cleaner.unref();
}

function shutdown(sig) {
  console.log('[bot] استلام ' + sig + ' — بحفظ الحالة وأقفل');
  polling = false;
  flushState();
  setTimeout(() => process.exit(0), 300);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => {
  console.log('[unhandled] ' + (e && e.message ? e.message : e));
});
process.on('uncaughtException', (e) => {
  console.log('[uncaught] ' + (e && e.stack ? e.stack : e));
});

(async () => {
  cleanTmp();
  await setupBot();
  startTimers();
  // تجهيز محرك الميديا في الخلفية (مش بيوقف البوت)
  ensureFfmpeg(null).then(p => {
    if (p) console.log('🎬 محرك الميديا جاهز: ' + p);
    else console.log('⚠️ محرك الميديا مش متاح — أدوات الصور المتقدمة والفيديو هتشتغل لما يتجهز');
  }).catch(() => {});
  await pollLoop();
})();
