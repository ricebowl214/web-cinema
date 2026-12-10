'use strict';
/**
 * 웹 영화관 서버 (의존성 없음, Node 18+)
 *  - 정적 파일:   GET  /
 *  - 실시간 통신: WebSocket /ws  (방/채팅/재생 동기화)
 *  - 영상 업로드: POST /upload   (방장 → 서버, 진행률은 클라이언트 XHR)
 *  - 영상 스트리밍: GET /media/:방코드/:영상ID (Range 지원 → 탐색 가능)
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const MAX_UPLOAD = (Number(process.env.MAX_UPLOAD_MB) || 1024) * 1024 * 1024;
const MAX_USERS = Number(process.env.MAX_USERS) || 20;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 50;
const MAX_WS_PAYLOAD = 64 * 1024;
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOAD_DIR = path.join(os.tmpdir(), 'web-cinema-uploads');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
for (const f of fs.readdirSync(UPLOAD_DIR)) fs.unlink(path.join(UPLOAD_DIR, f), () => {});

const rooms = new Map();   // code -> room
const clients = new Map(); // id -> client

/* ---------------------------------- 유틸 ---------------------------------- */
const clean = (s, max) =>
  [...String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim()].slice(0, max).join('');
const unlinkQuiet = (p) => p && fs.unlink(p, () => {});

function genCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let n = 0; n < 50; n++) {
    let c = '';
    for (let i = 0; i < 5; i++) c += chars[crypto.randomInt(chars.length)];
    if (!rooms.has(c)) return c;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

const MAX_VOICE = 8;
const voiceList = (r) => [...r.users.values()].filter((u) => u.voice).map((u) => ({ id: u.id, muted: !!u.muted }));
const publicVideo = (r) => (r.video ? { id: r.video.id, name: r.video.name, size: r.video.size, mime: r.video.mime } : null);
const userList = (r) => [...r.users.values()].map((u) => ({ id: u.id, nick: u.nick }));
const roomList = () =>
  [...rooms.values()].map((r) => ({
    code: r.code, name: r.name, count: r.users.size, max: MAX_USERS,
    host: r.users.get(r.hostId)?.nick || '', hasVideo: !!r.video,
  }));

/* ------------------------------ WebSocket 구현 ------------------------------ */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

function send(c, obj) {
  const s = c.socket;
  if (s.destroyed || !s.writable) return;
  s.write(frame(1, Buffer.from(JSON.stringify(obj))));
}

function broadcast(room, obj, exceptId) {
  const data = frame(1, Buffer.from(JSON.stringify(obj)));
  for (const u of room.users.values()) {
    if (u.id !== exceptId && !u.socket.destroyed && u.socket.writable) u.socket.write(data);
  }
}

function attachParser(socket, onText) {
  let buf = Buffer.alloc(0);
  let parts = [];
  let partsLen = 0;
  let partOp = 0;
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = !!(buf[0] & 0x80);
      const op = buf[0] & 0x0f;
      const masked = !!(buf[1] & 0x80);
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_PAYLOAD)) return socket.destroy();
        len = Number(big); off = 10;
      }
      if (!masked || len > MAX_WS_PAYLOAD) return socket.destroy();
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);

      if (op === 0x8) { socket.end(frame(0x8, Buffer.alloc(0))); return; }
      if (op === 0x9) { socket.write(frame(0xa, data)); continue; }
      if (op === 0xa) continue;
      if (op === 1 || op === 2) { partOp = op; parts = [data]; partsLen = len; }
      else if (op === 0) { parts.push(data); partsLen += len; if (partsLen > MAX_WS_PAYLOAD) return socket.destroy(); }
      else continue;
      if (fin) {
        const full = Buffer.concat(parts);
        parts = []; partsLen = 0;
        if (partOp === 1) onText(full.toString('utf8'));
      }
    }
  });
}

/* --------------------------------- 방 로직 --------------------------------- */
let lobbyTimer = null;
function scheduleLobby() {
  if (lobbyTimer) return;
  lobbyTimer = setTimeout(() => {
    lobbyTimer = null;
    const msg = { t: 'rooms', rooms: roomList() };
    for (const c of clients.values()) if (!c.room) send(c, msg);
  }, 150);
}

function sysChat(room, text) {
  const msg = { id: crypto.randomBytes(4).toString('hex'), sys: true, text, ts: Date.now() };
  room.chat.push(msg);
  if (room.chat.length > 100) room.chat.shift();
  broadcast(room, { t: 'chat', msg });
}

function joinRoom(c, room) {
  room.users.set(c.id, c);
  c.room = room;
  send(c, {
    t: 'joined', you: c.id,
    room: {
      code: room.code, name: room.name, hostId: room.hostId, users: userList(room),
      video: publicVideo(room), state: room.state,
      upload: room.upload ? { name: room.upload.name, pct: room.upload.pct } : null,
      chat: room.chat.slice(-60), voice: voiceList(room),
    },
  });
  broadcast(room, { t: 'users', users: userList(room), hostId: room.hostId }, c.id);
  sysChat(room, `${c.nick}님이 입장했어요.`);
  scheduleLobby();
}

function destroyRoom(room) {
  room.destroyed = true;
  if (room.video) unlinkQuiet(room.video.path);
  rooms.delete(room.code);
}

function leaveRoom(c) {
  const room = c.room;
  if (!room) return;
  c.room = null;
  const wasVoice = c.voice;
  c.voice = false; c.muted = false;
  room.users.delete(c.id);
  if (room.users.size === 0) { destroyRoom(room); scheduleLobby(); return; }
  if (wasVoice) broadcast(room, { t: 'voice', list: voiceList(room) });
  if (room.hostId === c.id) {
    room.hostId = room.users.keys().next().value;
    const nh = room.users.get(room.hostId);
    broadcast(room, { t: 'users', users: userList(room), hostId: room.hostId });
    sysChat(room, `${c.nick}님이 나가서 ${nh.nick}님이 새 방장이 되었어요.`);
  } else {
    broadcast(room, { t: 'users', users: userList(room), hostId: room.hostId });
    sysChat(room, `${c.nick}님이 나갔어요.`);
  }
  scheduleLobby();
}

const err = (c, message, kind) => send(c, { t: 'error', message, kind });

function onMessage(c, raw) {
  c.lastSeen = Date.now();
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (!m || typeof m.t !== 'string') return;
  const room = c.room;

  switch (m.t) {
    case 'ping':
      send(c, { t: 'pong', c: m.c, s: Date.now() });
      break;

    case 'create': {
      if (room) leaveRoom(c);
      c.nick = clean(m.nick, 12) || c.nick;
      if (rooms.size >= MAX_ROOMS) return err(c, '지금은 방을 더 만들 수 없어요. 잠시 후 다시 시도해 주세요.');
      const code = genCode();
      const r = {
        code, name: clean(m.name, 24) || `${c.nick}의 영화관`, hostId: c.id, users: new Map(),
        video: null, upload: null, chat: [], destroyed: false,
        state: { playing: false, pos: 0, ended: false, at: Date.now() },
      };
      rooms.set(code, r);
      joinRoom(c, r);
      break;
    }

    case 'join': {
      if (room) leaveRoom(c);
      c.nick = clean(m.nick, 12) || c.nick;
      const r = rooms.get(String(m.code || '').trim().toUpperCase());
      if (!r) return err(c, '방을 찾을 수 없어요. 코드를 다시 확인해 주세요.', 'join');
      if (r.users.size >= MAX_USERS) return err(c, `방이 가득 찼어요. (최대 ${MAX_USERS}명)`, 'join');
      joinRoom(c, r);
      break;
    }

    case 'leave':
      leaveRoom(c);
      scheduleLobby();
      break;

    case 'chat': {
      if (!room) return;
      const text = clean(m.text, 300);
      if (!text) return;
      const now = Date.now();
      c.chatTimes = (c.chatTimes || []).filter((t) => now - t < 3000);
      if (c.chatTimes.length >= 6) return err(c, '메시지를 너무 빨리 보내고 있어요. 잠시 후 다시 보내 주세요.');
      c.chatTimes.push(now);
      const msg = { id: crypto.randomBytes(4).toString('hex'), uid: c.id, nick: c.nick, text, ts: now, host: room.hostId === c.id };
      room.chat.push(msg);
      if (room.chat.length > 100) room.chat.shift();
      broadcast(room, { t: 'chat', msg });
      break;
    }

    case 'voice': {
      if (!room) return;
      const on = !!m.on;
      if (on && !c.voice && voiceList(room).length >= MAX_VOICE) return err(c, `음성채팅은 최대 ${MAX_VOICE}명까지 참여할 수 있어요.`, 'voice');
      c.voice = on; c.muted = on && !!m.muted;
      broadcast(room, { t: 'voice', list: voiceList(room) });
      break;
    }

    case 'rtc': {   // 음성 연결 정보(WebRTC 시그널링) 중계
      if (!room || !m.data || JSON.stringify(m.data).length > 20000) return;
      const target = room.users.get(String(m.to));
      if (target && target.voice) send(target, { t: 'rtc', from: c.id, data: m.data });
      break;
    }

    case 'sync': {
      if (!room || room.hostId !== c.id || !room.video) return;
      const pos = Number(m.pos);
      if (!Number.isFinite(pos)) return;
      const kind = ['play', 'pause', 'seek', 'hb', 'ended'].includes(m.kind) ? m.kind : 'hb';
      room.state = { playing: !!m.playing && !m.ended, pos: Math.max(0, pos), ended: !!m.ended, at: Date.now() };
      broadcast(room, { t: 'state', state: room.state, kind }, c.id);
      break;
    }
  }
}

/* ----------------------------------- HTTP ---------------------------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), Connection: status >= 400 ? 'close' : 'keep-alive' });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function serveMedia(req, res, code, vid) {
  const room = rooms.get(code.toUpperCase());
  if (!room || !room.video || room.video.id !== vid) { res.writeHead(404); return res.end('영상을 찾을 수 없어요.'); }
  const { path: file, size, mime } = room.video;
  const base = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  let start = 0, end = size - 1, status = 200;
  const range = req.headers.range;
  if (range) {
    const mt = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!mt || (mt[1] === '' && mt[2] === '')) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    if (mt[1] === '') { start = Math.max(0, size - Number(mt[2])); }
    else { start = Number(mt[1]); if (mt[2] !== '') end = Math.min(Number(mt[2]), size - 1); }
    if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    status = 206;
    base['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  base['Content-Length'] = end - start + 1;
  res.writeHead(status, base);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}


/* ----- 모든 영상은 720p로 고정(변환). ffmpeg/ffprobe가 없으면 원본 그대로 ----- */
const TARGET_HEIGHT = 720;
function probe(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=width,height', '-of', 'json', file],
      { timeout: 20000 }, (e, out) => {
        if (e) return resolve(null);
        try { const j = JSON.parse(out); resolve({ duration: Number(j.format.duration), short: Math.min(Number(j.streams[0].width), Number(j.streams[0].height)) }); } catch { resolve(null); }
      });
  });
}
async function fix720(room, file, vid) {
  const info = await probe(file);
  if (!info || !(info.duration > 0) || info.short <= TARGET_HEIGHT) return { file, mime: null, note: null };
  const outFile = file.replace(/\.bin$/, '.720.mp4');
  room.upload = { id: vid, name: room.upload ? room.upload.name : '', pct: 0, stage: 'encoding' };
  broadcast(room, { t: 'upload', stage: 'encoding', name: room.upload.name, pct: 0 });
  const ok = await new Promise((resolve) => {
    const ff = spawn('ffmpeg', ['-y', '-v', 'error', '-i', file, '-vf', `scale='if(gt(iw,ih),-2,${TARGET_HEIGHT})':'if(gt(iw,ih),${TARGET_HEIGHT},-2)'`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', outFile]);
    let last = 0;
    ff.stdout.on('data', (d) => {
      const mt = /out_time_us=(\d+)/.exec(String(d));
      const now = Date.now();
      if (mt && now - last > 500 && !room.destroyed) {
        last = now;
        const pct = Math.min(99, Math.floor((Number(mt[1]) / 1e6 / info.duration) * 100));
        if (room.upload) room.upload.pct = pct;
        broadcast(room, { t: 'upload', stage: 'encoding', name: room.upload ? room.upload.name : '', pct });
      }
    });
    ff.on('error', () => resolve(false));
    ff.on('close', (code) => resolve(code === 0));
  });
  if (!ok) { unlinkQuiet(outFile); return { file, mime: null, note: null }; }
  unlinkQuiet(file);
  return { file: outFile, mime: 'video/mp4', note: '영상을 720p로 맞췄어요.' };
}

function handleUpload(req, res) {
  const c = clients.get(String(req.headers['x-client-id'] || ''));
  const room = rooms.get(String(req.headers['x-room'] || '').toUpperCase());
  const reject = (status, error) => { json(res, status, { error }); req.resume(); };
  if (!c || !room || c.room !== room || room.hostId !== c.id) return reject(403, '방장만 영상을 올릴 수 있어요.');
  if (room.upload) return reject(409, '이미 영상을 올리는 중이에요.');
  const size = Number(req.headers['content-length']);
  if (!size) return reject(411, '파일 크기를 확인할 수 없어요. 다시 선택해 주세요.');
  if (size > MAX_UPLOAD) return reject(413, `파일이 너무 커요. 최대 ${Math.floor(MAX_UPLOAD / 1048576)}MB까지 올릴 수 있어요.`);

  let name = 'video';
  try { name = clean(decodeURIComponent(String(req.headers['x-file-name'] || 'video')).replace(/[\\/]/g, ''), 120) || 'video'; } catch {}
  const ct = String(req.headers['content-type'] || '');
  const mime = /^video\/[\w.+-]+$/.test(ct) ? ct : 'video/mp4';
  const vid = crypto.randomBytes(6).toString('hex');
  const file = path.join(UPLOAD_DIR, `${room.code}-${vid}.bin`);
  const out = fs.createWriteStream(file);

  room.upload = { id: vid, name, pct: 0 };
  broadcast(room, { t: 'upload', name, pct: 0 });

  let received = 0, lastBroadcast = 0, finished = false;
  const fail = () => {
    if (finished) return;
    finished = true;
    out.destroy();
    unlinkQuiet(file);
    if (room.upload && room.upload.id === vid) {
      room.upload = null;
      if (!room.destroyed) broadcast(room, { t: 'upload', pct: null });
    }
  };

  req.on('data', (chunk) => {
    received += chunk.length;
    if (received > MAX_UPLOAD) { fail(); json(res, 413, { error: '파일이 너무 커요.' }); req.destroy(); return; }
    const now = Date.now();
    if (now - lastBroadcast > 400 && room.upload) {
      lastBroadcast = now;
      room.upload.pct = Math.min(99, Math.floor((received / size) * 100));
      broadcast(room, { t: 'upload', name, pct: room.upload.pct });
    }
  });
  req.on('error', fail);
  req.on('close', () => { if (!req.complete) fail(); });
  out.on('error', () => { fail(); if (!res.headersSent) json(res, 500, { error: '서버에 영상을 저장하지 못했어요.' }); });
  req.pipe(out);

  out.on('finish', async () => {
    if (finished) return;
    if (received !== size) { fail(); return json(res, 400, { error: '업로드가 중간에 끊겼어요. 다시 시도해 주세요.' }); }
    finished = true;
    let final = { file, mime: null, note: null };
    try { final = await fix720(room, file, vid); } catch {}
    room.upload = null;
    if (room.destroyed) { unlinkQuiet(final.file); return json(res, 410, { error: '방이 이미 닫혔어요.' }); }
    if (room.video) unlinkQuiet(room.video.path);
    let finalSize = size;
    try { finalSize = fs.statSync(final.file).size; } catch {}
    room.video = { id: vid, name, size: finalSize, mime: final.mime || mime, path: final.file };
    room.state = { playing: false, pos: 0, ended: false, at: Date.now() };
    broadcast(room, { t: 'video', video: publicVideo(room), state: room.state });
    if (final.note) sysChat(room, final.note);
    json(res, 200, { ok: true, id: vid });
  });
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch { res.writeHead(400); return res.end(); }
  if (req.method === 'POST' && pathname === '/upload') return handleUpload(req, res);
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pathname === '/healthz') return json(res, 200, { ok: true, rooms: rooms.size });
    const mm = /^\/media\/([A-Za-z0-9]+)\/([a-f0-9]+)$/.exec(pathname);
    if (mm) return serveMedia(req, res, mm[1], mm[2]);
    return serveStatic(req, res, pathname);
  }
  res.writeHead(405); res.end();
});
// 긴 업로드가 끊기지 않도록 타임아웃 해제
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.timeout = 0;

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (req.url.split('?')[0] !== '/ws' || !key || String(req.headers.upgrade).toLowerCase() !== 'websocket') return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);

  const c = {
    id: crypto.randomBytes(6).toString('hex'), socket, room: null, lastSeen: Date.now(),
    nick: `관객${crypto.randomInt(1000, 9999)}`,
  };
  clients.set(c.id, c);
  attachParser(socket, (text) => onMessage(c, text));
  const bye = () => { if (!clients.has(c.id)) return; clients.delete(c.id); leaveRoom(c); };
  socket.on('close', bye);
  socket.on('error', () => socket.destroy());
  send(c, { t: 'welcome', id: c.id, maxUpload: MAX_UPLOAD, serverTime: Date.now() });
  send(c, { t: 'rooms', rooms: roomList() });
});

// 연결 유지 및 끊긴 연결 정리
setInterval(() => {
  const now = Date.now();
  for (const c of clients.values()) {
    if (now - c.lastSeen > 60000) { c.socket.destroy(); continue; }
    if (c.socket.writable) c.socket.write(frame(0x9, Buffer.alloc(0)));
  }
}, 25000).unref();

process.on('exit', () => { try { for (const f of fs.readdirSync(UPLOAD_DIR)) fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch {} });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

server.listen(PORT, () => {
  console.log(`\n🎬 웹 영화관 서버 실행 중`);
  console.log(`   이 컴퓨터:  http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log(`   같은 와이파이: http://${i.address}:${PORT}`);
  console.log(`   업로드 제한: ${Math.floor(MAX_UPLOAD / 1048576)}MB, 방당 최대 ${MAX_USERS}명\n`);
});
