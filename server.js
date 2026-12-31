'use strict';
// هم‌آهنگ: پلی‌لیست آنلاین با پخش هماهنگ. بدون هیچ پکیج خارجی (Node 18+)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA = path.join(__dirname, 'uploads');
const MAX_FILE = (Number(process.env.MAX_FILE_MB) || 30) * 1024 * 1024;
const MAX_ROOM = (Number(process.env.MAX_ROOM_MB) || 500) * 1024 * 1024;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 100;
const LEAD = 1500;                 // فرصت بارگذاری پیش از شروع پخش (ms)
const EMPTY_TTL = 60 * 60 * 1000;  // اتاق خالی بعد از یک ساعت حذف می‌شود
const TYPES = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.webm': 'audio/webm' };

fs.rmSync(DATA, { recursive: true, force: true }); // وضعیت در حافظه است؛ فایل‌های اجرای قبل پاک می‌شوند
fs.mkdirSync(DATA, { recursive: true });

const rooms = new Map();
const id = (n = 8) => crypto.randomBytes(n).toString('hex');
const clean = (s, max) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) { reject(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { const v = JSON.parse(body || '{}'); resolve(v && typeof v === 'object' ? v : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function snapshot(room) {
  const online = new Set([...room.clients.values()]);
  return {
    name: room.name, hostOnly: room.hostOnly, serverTime: Date.now(),
    tracks: room.tracks.map(t => ({ id: t.id, title: t.title, by: t.by, ownerId: t.ownerId, duration: t.duration })),
    current: room.current, playing: room.playing, position: room.position, startAt: room.startAt,
    members: [...online].map(tok => room.members.get(tok)).filter(Boolean)
      .map(m => ({ id: m.id, name: m.name, host: m.id === room.hostId, can: canControl(room, m) })),
  };
}
const canControl = (room, m) => m.id === room.hostId || !room.hostOnly || !!m.allowed;
function broadcast(room) {
  const msg = `data: ${JSON.stringify(snapshot(room))}\n\n`;
  for (const res of room.clients.keys()) res.write(msg);
}
const nowPos = r => r.playing ? r.position + Math.max(0, Date.now() - r.startAt) / 1000 : r.position;

// تنها جایی که وضعیت پخش تغییر می‌کند؛ پایان آهنگ را خود سرور زمان‌بندی می‌کند
function setPlayback(room, current, position, playing) {
  clearTimeout(room.timer);
  const track = room.tracks.find(t => t.id === current);
  room.current = track ? track.id : null;
  room.position = track ? Math.max(0, Math.min(position, track.duration || position)) : 0;
  room.playing = !!track && playing;
  room.startAt = Date.now() + LEAD;
  if (room.playing && track.duration) {
    room.timer = setTimeout(() => next(room), LEAD + (track.duration - room.position) * 1000 + 300);
  }
}
function next(room, step = 1) {
  const i = room.tracks.findIndex(t => t.id === room.current);
  const t = room.tracks[i + step];
  if (t) setPlayback(room, t.id, 0, true);
  else setPlayback(room, room.current, 0, false);
  broadcast(room);
}
function removeRoom(rid) {
  const room = rooms.get(rid);
  if (!room) return;
  clearTimeout(room.timer); clearTimeout(room.ttl);
  rooms.delete(rid);
  fs.rm(path.join(DATA, rid), { recursive: true, force: true }, () => {});
}
function armTtl(rid) {
  const room = rooms.get(rid);
  clearTimeout(room.ttl);
  room.ttl = setTimeout(() => removeRoom(rid), EMPTY_TTL);
}
function addMember(room, name) {
  const token = id(16);
  const member = { id: id(4), name: clean(name, 24) || 'مهمان' };
  room.members.set(token, member);
  return { token, memberId: member.id };
}

function upload(req, res, rid, room, member, url) {
  const fileName = clean(url.searchParams.get('name'), 120);
  const ext = path.extname(fileName).toLowerCase();
  const size = Number(req.headers['content-length']);
  if (!TYPES[ext]) return send(res, 415, { error: 'فقط فایل صوتی قبول می‌شود' });
  if (!size || size > MAX_FILE) return send(res, 413, { error: `حداکثر حجم هر آهنگ ${MAX_FILE / 1048576} مگابایت است` });
  if (room.used + size > MAX_ROOM) return send(res, 413, { error: 'فضای این اتاق پر شده' });
  room.used += size; // پیشاپیش رزرو می‌شود تا آپلودهای هم‌زمان از سقف رد نشوند
  const trackId = id();
  const file = path.join(DATA, rid, trackId + ext);
  const out = fs.createWriteStream(file);
  let done = false;
  const fail = () => {
    if (done) return; done = true;
    room.used -= size; out.destroy(); fs.rm(file, { force: true }, () => {});
  };
  out.on('error', () => { fail(); if (!res.headersSent) send(res, 500, { error: 'ذخیره نشد' }); });
  req.on('aborted', fail);
  out.on('finish', () => {
    if (done) return;
    if (!rooms.has(rid)) return fail();
    done = true;
    const duration = Number(url.searchParams.get('duration'));
    room.tracks.push({
      id: trackId, file, ext, size, title: fileName.slice(0, -ext.length) || 'بی‌نام',
      by: member.name, ownerId: member.id, duration: duration > 0 && duration < 36000 ? duration : 0,
    });
    if (!room.current) setPlayback(room, trackId, 0, true);
    broadcast(room);
    send(res, 200, { ok: true });
  });
  req.pipe(out);
}

function serveAudio(req, res, track) {
  const total = track.size;
  const headers = { 'Content-Type': TYPES[track.ext], 'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' };
  let start = 0, end = total - 1, code = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), end); }
    else start = Math.max(0, total - Number(m[2]));
    if (start > end || start >= total) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); return res.end(); }
    code = 206; headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(code, headers);
  const stream = fs.createReadStream(track.file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
  }
  if (url.pathname === '/api/time') return send(res, 200, { t: Date.now() });

  // موقت برای عیب‌یابی تونل/پراکسی: یک پد بزرگ اولیه و سپس رویداد هر نیم ثانیه
  if (url.pathname === '/api/debug-sse') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no' });
    res.flushHeaders?.();
    try { res.write(': ' + 'x'.repeat(16384) + '\n\n'); } catch {}
    let n = 0;
    const t = setInterval(() => {
      try { res.write(`data: {"n":${n++},"t":${Date.now()}}\n\n`); } catch {}
      if (n > 40) { clearInterval(t); try { res.end(); } catch {} }
    }, 500);
    req.on('close', () => clearInterval(t));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/rooms') {
    const b = await readJson(req);
    if (rooms.size >= MAX_ROOMS) return send(res, 503, { error: 'ظرفیت سرور پر است' });
    const rid = id(5);
    const room = { name: clean(b.roomName, 40) || 'اتاق موسیقی', hostOnly: !!b.hostOnly, members: new Map(),
      clients: new Map(), tracks: [], current: null, playing: false, position: 0, startAt: 0, used: 0 };
    fs.mkdirSync(path.join(DATA, rid));
    rooms.set(rid, room);
    const me = addMember(room, b.name);
    room.hostId = me.memberId;
    armTtl(rid);
    return send(res, 200, { room: rid, ...me });
  }

  if (parts[0] !== 'api' || parts[1] !== 'rooms') return send(res, 404, { error: 'پیدا نشد' });
  const rid = parts[2], action = parts[3];
  const room = rooms.get(rid);
  if (!room) return send(res, 404, { error: 'این اتاق وجود ندارد' });

  if (req.method === 'POST' && action === 'join') {
    const b = await readJson(req);
    if (room.members.size >= 500) return send(res, 503, { error: 'اتاق پر است' });
    return send(res, 200, { room: rid, ...addMember(room, b.name) });
  }

  const token = url.searchParams.get('token');
  const member = room.members.get(token);
  if (!member) return send(res, 401, { error: 'دوباره وارد اتاق شوید' });

  if (req.method === 'GET' && action === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no', 'Connection': 'keep-alive' });
    res.flushHeaders();
    res.socket?.setNoDelay?.(true); // ارسال فوری رویدادها؛ بدون تجمیع در بافر Nagle
    room.clients.set(res, token);
    clearTimeout(room.ttl);
    broadcast(room);
    const beat = setInterval(() => res.write(': ping\n\n'), 20000);
    res.on('close', () => {
      clearInterval(beat);
      room.clients.delete(res);
      if (!rooms.has(rid)) return;
      if (!room.clients.size) armTtl(rid);
      broadcast(room);
    });
    return;
  }
  if (req.method === 'GET' && action === 'track') {
    const track = room.tracks.find(t => t.id === parts[4]);
    return track ? serveAudio(req, res, track) : send(res, 404, { error: 'آهنگ پیدا نشد' });
  }
  if (req.method === 'POST' && action === 'upload') return upload(req, res, rid, room, member, url);

  if (req.method === 'POST' && action === 'control') {
    const b = await readJson(req);
    const isHost = member.id === room.hostId;
    const track = room.tracks.find(t => t.id === b.trackId);
    // مدیریت دسترسی: فقط مدیر اتاق
    if (b.type === 'openAll' || b.type === 'permit') {
      if (!isHost) return send(res, 403, { error: 'فقط مدیر اتاق می‌تواند دسترسی بدهد' });
      if (b.type === 'openAll') {
        room.hostOnly = !b.allow;
        // بستن دسترسی همگانی، مجوزهای تک‌نفره را نگه می‌دارد
      } else {
        const target = [...room.members.values()].find(m => m.id === b.memberId);
        if (!target) return send(res, 404, { error: 'این عضو پیدا نشد' });
        target.allowed = !!b.allow;
      }
    } else if (b.type === 'remove') {
      if (!track) return send(res, 404, { error: 'آهنگ پیدا نشد' });
      if (!isHost && track.ownerId !== member.id) return send(res, 403, { error: 'فقط آپلودکننده یا میزبان می‌تواند حذف کند' });
      const i = room.tracks.indexOf(track);
      room.tracks.splice(i, 1);
      room.used -= track.size;
      fs.rm(track.file, { force: true }, () => {});
      if (room.current === track.id) {
        const n = room.tracks[i];
        setPlayback(room, n ? n.id : null, 0, room.playing);
      }
    } else {
      if (b.type !== 'ended' && !canControl(room, member)) return send(res, 403, { error: 'اجازه‌ی کنترل پخش ندارید' });
      const pos = Number.isFinite(b.position) ? b.position : nowPos(room);
      if (b.type === 'play') setPlayback(room, room.current, pos, true);
      else if (b.type === 'pause') setPlayback(room, room.current, nowPos(room), false);
      else if (b.type === 'seek') setPlayback(room, room.current, pos, room.playing);
      else if (b.type === 'select' && track) setPlayback(room, track.id, 0, true);
      else if (b.type === 'next' || b.type === 'prev') { next(room, b.type === 'next' ? 1 : -1); return send(res, 200, { ok: true }); }
      // برای فایلی که مدتش معلوم نبوده؛ شناسه‌ی آهنگ جلوی رد شدن دوباره را می‌گیرد
      else if (b.type === 'ended' && track && track.id === room.current && !track.duration) { next(room); return send(res, 200, { ok: true }); }
      else return send(res, 200, { ok: false });
    }
    broadcast(room);
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'پیدا نشد' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(() => { if (!res.headersSent) send(res, 400, { error: 'درخواست نامعتبر' }); });
});
server.listen(PORT, () => console.log(`http://localhost:${PORT}`));
