'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const el = {};
  ['conn', 'toasts', 'lobby', 'room', 'nick', 'roomNameInput', 'createBtn', 'codeInput', 'joinBtn', 'roomList', 'roomEmpty', 'roomCount',
    'leaveBtn', 'roomTitle', 'roomCode', 'inviteBtn', 'screenWrap', 'video', 'ovEmpty', 'emptyText', 'emptyPick', 'ovUpload', 'upTitle',
    'upBar', 'upInfo', 'upCancel', 'ovTap', 'ovBuffer', 'ovEnd', 'nowName', 'pickBtn', 'gbar', 'gTime', 'gDur', 'gPos', 'gBuf', 'gMute',
    'gFull', 'volVideo', 'volVideoOut', 'volVideoIcon', 'volVoice', 'volVoiceOut', 'volVoiceIcon', 'fileInput', 'users', 'msgs', 'chatForm', 'chatInput', 'sendBtn', 'voiceBtn'].forEach((id) => (el[id] = $(id)));
  const v = el.video;

  const S = {
    ws: null, id: null, connected: false, maxUpload: 500 * 1024 * 1024,
    room: null, video: null, remote: null, rejoin: null,
    samples: [], offset: 0, xhr: null, localFile: null, blobInUse: null, wake: null, reconnectTimer: null, pingTimer: null,
  };
  const isHost = () => !!S.room && S.room.hostId === S.id;
  const serverNow = () => Date.now() + S.offset;

  /* ------------------------------- 유틸 ------------------------------- */
  function toast(text, type = '') {
    const d = document.createElement('div');
    d.className = 'toast ' + type;
    d.textContent = text;
    d.addEventListener('click', () => d.remove());   // 탭하면 바로 닫기
    el.toasts.appendChild(d);
    setTimeout(() => d.remove(), type === 'error' ? 5000 : 3000);
  }
  const fmtSize = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + 'GB' : (b / 1048576).toFixed(b >= 10485760 ? 0 : 1) + 'MB');
  const fmtTime = (s) => {
    if (!isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
  };
  const clock = (ts) => new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  const show = (n, on) => n.classList.toggle('hidden', !on);

  /* ----------------------------- 닉네임 ------------------------------ */
  el.nick.value = localStorage.getItem('wc_nick') || '관객' + Math.floor(1000 + Math.random() * 9000);
  const getNick = () => {
    const n = el.nick.value.trim();
    if (!n) { toast('닉네임을 입력해 주세요.', 'error'); el.nick.focus(); return null; }
    localStorage.setItem('wc_nick', n);
    return n;
  };
  el.nick.addEventListener('change', () => { if (el.nick.value.trim()) localStorage.setItem('wc_nick', el.nick.value.trim()); });

  /* --------------------------- WebSocket ----------------------------- */
  function send(obj) {
    if (S.ws && S.ws.readyState === 1) { S.ws.send(JSON.stringify(obj)); return true; }
    return false;
  }

  function connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    S.ws = ws;
    ws.onopen = () => {
      S.connected = true; show(el.conn, false);
      S.samples = [];
      for (let i = 0; i < 4; i++) setTimeout(ping, i * 250);
      clearInterval(S.pingTimer);
      S.pingTimer = setInterval(ping, 10000);
    };
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } onMsg(m); };
    ws.onclose = () => {
      if (S.ws !== ws) return;
      S.connected = false; S.id = null; clearInterval(S.pingTimer);
      stopVoice(true);
      show(el.conn, true);
      clearTimeout(S.reconnectTimer);
      S.reconnectTimer = setTimeout(connect, 1500);
    };
  }
  el.conn.addEventListener('click', () => show(el.conn, false));
  const ping = () => send({ t: 'ping', c: Date.now() });

  function onMsg(m) {
    switch (m.t) {
      case 'welcome':
        S.id = m.id; S.maxUpload = m.maxUpload;
        S.offset = m.serverTime - Date.now();
        if (S.rejoin) { S.rejoining = true; send({ t: 'join', code: S.rejoin, nick: el.nick.value.trim() }); }
        break;
      case 'pong': {
        const now = Date.now(), rtt = now - m.c;
        S.samples.push({ rtt, off: m.s + rtt / 2 - now });
        if (S.samples.length > 8) S.samples.shift();
        S.offset = S.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off;
        break;
      }
      case 'rooms': renderRooms(m.rooms); break;
      case 'joined': enterRoom(m); break;
      case 'users':
        if (!S.room) break;
        S.room.users = m.users;
        { const was = isHost(); S.room.hostId = m.hostId; renderUsers(); if (was !== isHost()) updateRole(true); }
        break;
      case 'chat': addChat(m.msg); break;
      case 'voice': onVoiceList(m.list); break;
      case 'rtc': onRtc(m.from, m.data); break;
      case 'video': setVideo(m.video, m.state); break;
      case 'state': S.remote = m.state; if (!isHost()) applyRemote(m.kind !== 'hb'); break;
      case 'upload': onUploadMsg(m); break;
      case 'error':
        toast(m.message, 'error');
        if (m.kind === 'voice') stopVoice(true);
        if (m.kind === 'join' && S.rejoining) { S.rejoining = false; resetRoom(); }
        break;
    }
  }

  /* ------------------------------- 로비 ------------------------------- */
  function renderRooms(list) {
    el.roomList.textContent = '';
    el.roomCount.textContent = list.length ? `(${list.length})` : '';
    show(el.roomEmpty, !list.length);
    for (const r of list) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.className = 'ticket';
      const main = document.createElement('div'); main.className = 'main';
      const nm = document.createElement('div'); nm.className = 'name'; nm.textContent = r.name;
      const sub = document.createElement('div'); sub.className = 'sub';
      sub.textContent = `방장 ${r.host} · ${r.count}/${r.max}명${r.hasVideo ? ' · 영상 준비됨' : ''}`;
      main.append(nm, sub);
      const stub = document.createElement('div'); stub.className = 'stub';
      const code = document.createElement('b'); code.textContent = r.code;
      stub.append('입장', code);
      b.append(main, stub);
      b.onclick = () => joinByCode(r.code);
      li.appendChild(b);
      el.roomList.appendChild(li);
    }
  }

  function joinByCode(code) {
    const nick = getNick(); if (!nick) return;
    if (!S.connected) return toast('서버에 연결 중이에요. 잠시 후 다시 시도해 주세요.', 'error');
    send({ t: 'join', code, nick });
  }
  el.createBtn.onclick = () => {
    const nick = getNick(); if (!nick) return;
    if (!S.connected) return toast('서버에 연결 중이에요. 잠시 후 다시 시도해 주세요.', 'error');
    send({ t: 'create', name: el.roomNameInput.value.trim(), nick });
  };
  el.joinBtn.onclick = () => {
    const code = el.codeInput.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 4) return toast('방 코드를 입력해 주세요.', 'error');
    joinByCode(code);
  };
  el.codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.joinBtn.click(); });
  el.roomNameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.createBtn.click(); });

  const urlCode = new URLSearchParams(location.search).get('room');
  if (urlCode) {
    el.codeInput.value = urlCode.toUpperCase().slice(0, 6);
    toast('방 코드가 입력됐어요. 닉네임을 확인하고 입장을 눌러 주세요.', 'ok');
  }

  /* -------------------------------- 방 -------------------------------- */
  function enterRoom(m) {
    S.rejoining = false;
    const r = m.room;
    S.room = { code: r.code, name: r.name, hostId: r.hostId, users: r.users };
    S.rejoin = r.code;
    el.roomTitle.textContent = r.name;
    el.roomCode.textContent = r.code;
    document.title = `${r.name} · 웹 영화관`;
    el.msgs.textContent = '';
    r.chat.forEach((c) => addChat(c, true));
    el.msgs.scrollTop = el.msgs.scrollHeight;
    S.voice = new Map((r.voice || []).map((x) => [x.id, x.muted]));
    renderUsers();
    show(el.lobby, false); show(el.room, true);
    updateRole(false);
    if (r.video) setVideo(r.video, r.state); else clearVideo();
    if (r.upload && r.upload.pct != null) onUploadMsg({ name: r.upload.name, pct: r.upload.pct });
    history.replaceState(null, '', location.pathname);
  }

  function resetRoom() {
    stopVoice(true);
    if (S.xhr) { S.xhr.abort(); S.xhr = null; }
    clearVideo();
    v.pause(); v.removeAttribute('src'); v.load();
    S.room = null; S.rejoin = null; S.remote = null; S.video = null;
    if (S.blobInUse) { URL.revokeObjectURL(S.blobInUse); S.blobInUse = null; }
    S.localFile = null;
    show(el.room, false); show(el.lobby, true);
    document.title = '웹 영화관';
  }

  el.leaveBtn.onclick = () => {
    if (isHost() && S.room.users.length > 1 && !confirm('나가면 방장 권한이 다른 사람에게 넘어가요. 나갈까요?')) return;
    send({ t: 'leave' });
    resetRoom();
  };

  el.inviteBtn.onclick = async () => {
    const url = `${location.origin}/?room=${S.room.code}`;
    try {
      if (navigator.share) { await navigator.share({ title: '웹 영화관', text: `"${S.room.name}" 방에서 같이 봐요! 코드: ${S.room.code}`, url }); return; }
    } catch (e) { if (e && e.name === 'AbortError') return; }
    try { await navigator.clipboard.writeText(url); }
    catch {
      const t = document.createElement('textarea'); t.value = url; document.body.appendChild(t); t.select();
      try { document.execCommand('copy'); } catch {} t.remove();
    }
    toast('초대 링크를 복사했어요.', 'ok');
  };

  function renderUsers() {
    el.users.textContent = '';
    const lb = document.createElement('span'); lb.className = 'label'; lb.textContent = `접속자 ${S.room.users.length}`;
    el.users.appendChild(lb);
    const sorted = [...S.room.users].sort((a, b) => (b.id === S.room.hostId) - (a.id === S.room.hostId));
    for (const u of sorted) {
      const c = document.createElement('span');
      c.className = 'chip' + (u.id === S.room.hostId ? ' host' : '');
      const vm = S.voice && S.voice.has(u.id) ? (S.voice.get(u.id) ? '🔇 ' : '🎙 ') : '';
      c.append(vm + (u.id === S.room.hostId ? '👑 ' : '') + u.nick);
      if (u.id === S.id) { const me = document.createElement('em'); me.textContent = '나'; c.appendChild(me); }
      el.users.appendChild(c);
    }
  }

  function updateRole(announce) {
    const host = isHost();
    v.controls = host;
    show(el.pickBtn, host); show(el.emptyPick, host); show(el.gbar, !host);
    el.emptyText.textContent = host ? '상영할 영상을 선택하세요. 선택한 영상은 방 안의 모두에게 전송돼요.' : '방장이 영상을 고르는 중이에요…';
    if (host && announce) toast('이제 당신이 방장이에요. 영상을 직접 조작할 수 있어요.', 'ok');
    if (!host) applyRemote(true);
  }

  /* ------------------------------ 채팅 ------------------------------- */
  function addChat(msg, silent) {
    const li = document.createElement('li');
    if (msg.sys) { li.className = 'msg sys'; li.textContent = msg.text; }
    else {
      li.className = 'msg' + (msg.uid === S.id ? ' mine' : '') + (msg.host ? ' host' : '');
      const meta = document.createElement('div'); meta.className = 'meta';
      const nick = document.createElement('span'); nick.className = 'nick'; nick.textContent = msg.nick;
      meta.appendChild(nick);
      if (msg.host) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = '방장'; meta.appendChild(b); }
      const tm = document.createElement('time'); tm.textContent = clock(msg.ts); meta.appendChild(tm);
      const bub = document.createElement('div'); bub.className = 'bubble'; bub.textContent = msg.text;
      li.append(meta, bub);
    }
    const box = el.msgs;
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.appendChild(li);
    while (box.children.length > 200) box.firstChild.remove();
    if (!silent && (near || msg.uid === S.id)) box.scrollTop = box.scrollHeight;
  }

  el.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.chatInput.value.trim();
    if (!text) return;
    if (!send({ t: 'chat', text })) return toast('연결이 끊겨 메시지를 보내지 못했어요.', 'error');
    el.chatInput.value = '';
    el.chatInput.focus();
  });
  el.sendBtn.addEventListener('mousedown', (e) => e.preventDefault()); // 키보드 유지

  /* --------------------------- 영상 업로드 ---------------------------- */
  const pick = () => el.fileInput.click();
  el.pickBtn.onclick = pick;
  el.emptyPick.onclick = pick;
  el.fileInput.addEventListener('change', () => {
    const f = el.fileInput.files[0];
    el.fileInput.value = '';
    if (f) startUpload(f);
  });

  function guessMime(f) {
    if (f.type) return f.type;
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    return { mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', ogv: 'video/ogg' }[ext] || 'video/mp4';
  }

  function startUpload(f) {
    if (!isHost()) return toast('방장만 영상을 선택할 수 있어요.', 'error');
    if (S.xhr) return toast('이미 영상을 올리는 중이에요.');
    if (!(/^video\//.test(f.type) || /\.(mp4|m4v|mov|webm|mkv|ogv|3gp)$/i.test(f.name))) return toast('동영상 파일만 선택할 수 있어요.', 'error');
    if (f.size > S.maxUpload) return toast(`파일이 너무 커요. 최대 ${fmtSize(S.maxUpload)}까지 가능해요. (선택한 파일: ${fmtSize(f.size)})`, 'error');
    if (f.size === 0) return toast('빈 파일이에요. 다른 영상을 선택해 주세요.', 'error');
    const mime = guessMime(f);
    if (!v.canPlayType(mime)) toast('이 기기에서 재생이 어려운 형식일 수 있어요. mp4(H.264) 파일을 권장해요.', 'warn');

    v.pause();
    const local = { name: f.name, size: f.size, url: URL.createObjectURL(f) };
    S.localFile = local;
    const xhr = new XMLHttpRequest();
    S.xhr = xhr;
    xhr.open('POST', '/upload');
    xhr.setRequestHeader('x-client-id', S.id);
    xhr.setRequestHeader('x-room', S.room.code);
    xhr.setRequestHeader('x-file-name', encodeURIComponent(f.name));
    xhr.setRequestHeader('Content-Type', mime);

    const t0 = Date.now();
    show(el.ovEmpty, false); show(el.ovEnd, false);
    showUpload(true, `"${f.name}" 올리는 중`, 0, '준비 중…', true);
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.floor((e.loaded / e.total) * 100);
      const sp = e.loaded / Math.max(1, (Date.now() - t0) / 1000);
      showUpload(true, `"${f.name}" 올리는 중`, pct, `${fmtSize(e.loaded)} / ${fmtSize(e.total)} · ${fmtSize(sp)}/초`, true);
    };
    const fail = (msg) => {
      S.xhr = null;
      if (S.localFile === local && local.url !== S.blobInUse) URL.revokeObjectURL(local.url);
      if (S.localFile === local) S.localFile = null;
      showUpload(false);
      show(el.ovEmpty, !S.video);
      if (msg) toast(msg, 'error');
    };
    xhr.onload = () => {
      S.xhr = null;
      if (xhr.status === 200) { showUpload(false); return; }
      let msg = '영상을 올리지 못했어요. 다시 시도해 주세요.';
      try { msg = JSON.parse(xhr.responseText).error || msg; } catch {}
      fail(msg);
    };
    xhr.onerror = () => fail('네트워크 오류로 영상을 올리지 못했어요. 연결을 확인하고 다시 시도해 주세요.');
    xhr.ontimeout = xhr.onerror;
    xhr.onabort = () => fail('영상 올리기를 취소했어요.');
    xhr.send(f);
  }

  el.upCancel.onclick = () => { if (S.xhr) S.xhr.abort(); };

  function showUpload(on, title, pct, info, canCancel) {
    show(el.ovUpload, on);
    if (!on) return;
    el.upTitle.textContent = title;
    el.upBar.style.width = (pct || 0) + '%';
    el.upInfo.textContent = (pct != null ? pct + '% ' : '') + (info ? '· ' + info : '');
    show(el.upCancel, !!canCancel);
  }

  function onUploadMsg(m) {
    if (S.xhr && m.stage !== 'encoding') return; // 방장은 업로드 중엔 자신의 XHR 진행률 사용
    if (m.pct == null) { showUpload(false); show(el.ovEmpty, !S.video); return; }
    show(el.ovEmpty, false);
    if (m.stage === 'encoding') showUpload(true, '화질을 720p로 맞추는 중이에요', m.pct, '잠시만 기다려 주세요', false);
    else showUpload(true, '방장이 영상을 전송하는 중이에요', m.pct, m.name, false);
  }

  /* ----------------------------- 영상 / 동기화 ----------------------------- */
  function clearVideo() {
    S.video = null; S.remote = null;
    show(el.ovEmpty, true); show(el.ovEnd, false); show(el.ovTap, false); show(el.ovBuffer, false); showUpload(false);
    el.nowName.textContent = '상영 중인 영상이 없어요';
  }

  function setVideo(video, state) {
    S.video = video;
    S.remote = state;
    let url = `/media/${S.room.code}/${video.id}`;
    const lf = S.localFile;
    if (isHost() && lf && lf.name === video.name && lf.size === video.size) url = lf.url; // 방장은 로컬 파일로 바로 재생
    if (v.dataset.src !== url) {
      v.dataset.src = url;
      v.src = url;
      v.load();
    }
    if (S.blobInUse && S.blobInUse !== url) URL.revokeObjectURL(S.blobInUse);
    S.blobInUse = url.startsWith('blob:') ? url : null;
    showUpload(false); show(el.ovEmpty, false); show(el.ovEnd, false);
    el.nowName.textContent = '🎞 ' + video.name;
  }

  const targetPos = (st) => Math.max(0, st.pos + (st.playing ? (serverNow() - st.at) / 1000 : 0));

  function applyRemote(force) {
    if (isHost() || !S.remote || !v.getAttribute('src') || v.readyState < 1) return;
    const st = S.remote;
    if (st.ended) {
      v.pause(); show(el.ovEnd, true); show(el.ovTap, false);
      if (isFinite(v.duration) && Math.abs(v.currentTime - v.duration) > 0.5) v.currentTime = v.duration;
      return;
    }
    show(el.ovEnd, false);
    const tp = targetPos(st);
    const dur = v.duration;
    const diff = v.currentTime - tp;
    if (st.playing) {
      if (isFinite(dur) && tp >= dur - 0.1) return;          // 끝 부근: 방장의 종료 신호를 기다림
      if (force || Math.abs(diff) > 0.6) { v.currentTime = tp; v.playbackRate = 1; }
      else v.playbackRate = Math.abs(diff) > 0.15 ? (diff > 0 ? 0.95 : 1.05) : 1;
      if (v.paused && !v.ended) {
        const p = v.play();
        if (p && p.then) p.then(() => show(el.ovTap, false)).catch((e) => { if (e && e.name === 'NotAllowedError') show(el.ovTap, true); });
      }
    } else {
      v.playbackRate = 1;
      if (!v.paused) v.pause();
      if (force || Math.abs(diff) > 0.1) v.currentTime = tp;
      show(el.ovTap, false);
    }
  }

  setInterval(() => { if (!isHost()) applyRemote(false); }, 1000);
  v.addEventListener('loadedmetadata', () => { el.gDur.textContent = fmtTime(v.duration); applyRemote(true); });
  el.ovTap.addEventListener('click', () => { applyRemote(true); });
  document.addEventListener('pointerdown', () => { if (!isHost() && S.room) applyRemote(false); }, { passive: true });

  // 방장 → 서버 → 참가자
  function hostSend(kind) {
    if (!isHost() || !S.video) return;
    const ended = v.ended;
    send({ t: 'sync', kind, playing: !v.paused && !ended, pos: ended && isFinite(v.duration) ? v.duration : v.currentTime, ended });
  }
  v.addEventListener('play', () => { show(el.ovEnd, false); hostSend('play'); });
  v.addEventListener('pause', () => { if (!v.ended) hostSend('pause'); });
  v.addEventListener('seeked', () => { show(el.ovEnd, false); hostSend('seek'); });
  v.addEventListener('ended', () => { if (isHost()) show(el.ovEnd, true); hostSend('ended'); });
  setInterval(() => { if (isHost() && !v.paused) hostSend('hb'); }, 4000);

  // 버퍼링 표시 / 참가자 진행 바
  v.addEventListener('waiting', () => show(el.ovBuffer, true));
  ['playing', 'canplay', 'pause'].forEach((ev) => v.addEventListener(ev, () => show(el.ovBuffer, false)));
  function updateBar() {
    if (isHost()) return;
    const d = v.duration;
    el.gTime.textContent = fmtTime(v.currentTime);
    if (isFinite(d) && d > 0) {
      el.gPos.style.width = (v.currentTime / d) * 100 + '%';
      let be = 0;
      for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5) be = Math.max(be, v.buffered.end(i));
      el.gBuf.style.width = (be / d) * 100 + '%';
    }
  }
  ['timeupdate', 'progress', 'durationchange'].forEach((ev) => v.addEventListener(ev, () => { el.gDur.textContent = fmtTime(v.duration); updateBar(); }));
  v.addEventListener('error', () => {
    if (!v.getAttribute('src')) return;
    toast('이 기기에서 영상을 재생할 수 없어요. (지원하지 않는 형식이거나 전송이 중단됐어요)', 'error');
  });

  /* ---------------------------- 소리 크기 조절 ---------------------------- */
  const loadVol = (k) => { try { const n = Number(localStorage.getItem(k)); return localStorage.getItem(k) === null || !isFinite(n) ? 100 : Math.min(100, Math.max(0, n)); } catch { return 100; } };
  const saveVol = (k, n) => { try { localStorage.setItem(k, String(n)); } catch {} };
  const icon = (n, on) => (n === 0 ? '🔇' : on);
  const VOL = { video: loadVol('wc_vol_video'), voice: loadVol('wc_vol_voice') };

  function applyVideoVol() {
    v.volume = VOL.video / 100;
    el.volVideo.value = VOL.video;
    el.volVideoOut.textContent = VOL.video;
    el.volVideoIcon.textContent = icon(VOL.video, '🎬');
    el.gMute.textContent = v.muted || VOL.video === 0 ? '🔇' : '🔊';
  }
  function applyVoiceVol() {
    for (const a of V.audios.values()) a.volume = VOL.voice / 100;
    el.volVoice.value = VOL.voice;
    el.volVoiceOut.textContent = VOL.voice;
    el.volVoiceIcon.textContent = icon(VOL.voice, '🎙');
  }
  el.volVideo.addEventListener('input', () => {
    VOL.video = Number(el.volVideo.value);
    if (VOL.video > 0) v.muted = false;
    saveVol('wc_vol_video', VOL.video);
    applyVideoVol();
  });
  el.volVoice.addEventListener('input', () => {
    VOL.voice = Number(el.volVoice.value);
    saveVol('wc_vol_voice', VOL.voice);
    applyVoiceVol();
  });
  el.gMute.onclick = () => {
    if (VOL.video === 0) { VOL.video = 100; v.muted = false; saveVol('wc_vol_video', VOL.video); }
    else v.muted = !v.muted;
    applyVideoVol();
  };
  el.gFull.onclick = () => {
    const w = el.screenWrap;
    if (document.fullscreenElement) return document.exitFullscreen();
    if (w.requestFullscreen) w.requestFullscreen().catch(() => {});
    else if (w.webkitRequestFullscreen) w.webkitRequestFullscreen();
    else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
  };

  // 화면 켜짐 유지
  async function wake(on) {
    try {
      if (on && 'wakeLock' in navigator && !S.wake) { S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener('release', () => (S.wake = null)); }
      else if (!on && S.wake) { await S.wake.release(); S.wake = null; }
    } catch {}
  }
  v.addEventListener('playing', () => wake(true));
  v.addEventListener('pause', () => wake(false));
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !v.paused) wake(true); });

  /* ----------------------------- 음성채팅 ----------------------------- */
  // 마이크 권한은 음성 버튼을 눌렀을 때만 요청해요. (방 안 음성 참가자끼리 P2P 연결)
  const V = { on: false, stream: null, pcs: new Map(), pending: new Map(), audios: new Map(), muted: false, init: false };
  applyVideoVol(); applyVoiceVol();
  S.voice = new Map();
  const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }] };

  el.voiceBtn.onclick = () => { if (V.on) stopVoice(false); else startVoice(); };

  async function startVoice() {
    if (!S.room || V.on || el.voiceBtn.disabled) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
      return toast('음성채팅은 https 주소(또는 localhost)에서만 쓸 수 있어요. 보안 연결로 접속해 주세요.', 'error');
    if (typeof RTCPeerConnection === 'undefined') return toast('이 브라우저는 음성채팅을 지원하지 않아요.', 'error');
    el.voiceBtn.disabled = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    } catch (e) {
      el.voiceBtn.disabled = false;
      const n = e && e.name;
      toast(n === 'NotAllowedError' || n === 'SecurityError' ? '마이크 권한이 꺼져 있어요. 주소창 옆 사이트 설정에서 마이크를 허용한 뒤 다시 눌러 주세요.'
        : n === 'NotFoundError' ? '사용할 수 있는 마이크를 찾지 못했어요.' : '마이크를 켜지 못했어요. 다른 앱이 마이크를 쓰고 있는지 확인해 주세요.', 'error');
      return;
    }
    el.voiceBtn.disabled = false;
    if (!S.room || !S.connected) { stream.getTracks().forEach((t) => t.stop()); return; }
    V.stream = stream; V.on = true; V.init = false; V.muted = false;
    updateVoiceUi();
    send({ t: 'voice', on: true, muted: false });
    toast('음성채팅 ON — 다시 누르면 꺼져요.', 'ok');
  }

  function stopVoice(silent) {
    if (!V.on && !V.stream) return;
    if (V.stream) V.stream.getTracks().forEach((t) => t.stop());
    [...V.pcs.keys()].forEach(closePeer);
    V.stream = null; V.on = false; V.init = false; V.muted = false; V.pending.clear();
    if (!silent) send({ t: 'voice', on: false });
    updateVoiceUi();
  }

  function updateVoiceUi() {
    el.voiceBtn.classList.toggle('on', V.on);
    el.voiceBtn.setAttribute('aria-checked', String(V.on));
    document.getElementById('voiceLbl').textContent = V.on ? '음성 ON' : '음성 OFF';
  }

  function onVoiceList(list) {
    S.voice = new Map(list.map((x) => [x.id, x.muted]));
    if (S.room) renderUsers();
    if (!V.on) return;
    if (!V.init) { V.init = true; for (const x of list) if (x.id !== S.id) callPeer(x.id); } // 나중에 들어온 사람이 먼저 연결을 걸어요
    for (const id of [...V.pcs.keys()]) if (!S.voice.has(id)) closePeer(id);
  }

  function makePc(id) {
    const pc = new RTCPeerConnection(ICE);
    V.pcs.set(id, pc);
    V.stream.getTracks().forEach((t) => pc.addTrack(t, V.stream));
    pc.onicecandidate = (e) => { if (e.candidate) send({ t: 'rtc', to: id, data: { candidate: e.candidate } }); };
    pc.ontrack = (e) => {
      let a = V.audios.get(id);
      if (!a) { a = document.createElement('audio'); a.autoplay = true; a.setAttribute('playsinline', ''); document.body.appendChild(a); V.audios.set(id, a); }
      a.volume = VOL.voice / 100;
      a.srcObject = e.streams[0];
      a.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') closePeer(id); };
    return pc;
  }

  function closePeer(id) {
    const pc = V.pcs.get(id);
    if (pc) { pc.onicecandidate = pc.ontrack = pc.onconnectionstatechange = null; try { pc.close(); } catch {} V.pcs.delete(id); }
    const a = V.audios.get(id);
    if (a) { a.srcObject = null; a.remove(); V.audios.delete(id); }
    V.pending.delete(id);
  }

  async function callPeer(id) {
    try {
      const pc = makePc(id);
      await pc.setLocalDescription(await pc.createOffer());
      send({ t: 'rtc', to: id, data: { sdp: pc.localDescription } });
    } catch { closePeer(id); }
  }

  async function flushIce(id, pc) {
    for (const c of V.pending.get(id) || []) { try { await pc.addIceCandidate(c); } catch {} }
    V.pending.delete(id);
  }

  async function onRtc(from, d) {
    if (!V.on || !d) return;
    try {
      if (d.sdp && d.sdp.type === 'offer') {
        closePeer(from);
        const pc = makePc(from);
        await pc.setRemoteDescription(d.sdp);
        await flushIce(from, pc);
        await pc.setLocalDescription(await pc.createAnswer());
        send({ t: 'rtc', to: from, data: { sdp: pc.localDescription } });
      } else if (d.sdp && d.sdp.type === 'answer') {
        const pc = V.pcs.get(from);
        if (pc) { await pc.setRemoteDescription(d.sdp); await flushIce(from, pc); }
      } else if (d.candidate) {
        const pc = V.pcs.get(from);
        if (pc && pc.remoteDescription) await pc.addIceCandidate(d.candidate);
        else V.pending.set(from, [...(V.pending.get(from) || []), d.candidate]);
      }
    } catch { /* 연결 실패는 무시하고 다음 시도에 맡김 */ }
  }

  connect();
})();
