// Synced listening: people in a room hear the same song at the same moment, from anywhere.
//
// One member is the DJ: their app plays from its own library, streams the song to the
// others (kept in memory, never saved) and tells them where it is (play / pause / position).
// The host runs the clock. Members can contribute their own tracks and control
// playback according to the permissions on their relay socket.
// Everything goes through a tiny relay (sync-server/, Cloudflare Workers).
(() => {
  // The relay's address (also editable in the SYNC tab).
  const DEFAULT_SERVER = 'https://mzika-sync.kami-p.workers.dev';

  const CHUNK = 192 * 1024;          // song bytes per WebSocket message
  const DRIFT = 0.25;                // seconds of drift we put up with before seeking
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
  const now = () => performance.timeOrigin + performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const CMD_LABEL = { toggle: 'PLAY/PAUSE', next: 'NEXT SONG', prev: 'PREVIOUS SONG', seek: 'SEEK', fx: 'FX' };
  const sameFx = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  window.createSync = function createSync(app) {
    const { player, invoke, toast } = app;
    let ws = null, me = null, owner = null, code = '', members = 0, gotHello = false;
    let roles = {}, transfer = null, remoteId = 0;
    const offers = new Map();
    let dj = null;                    // id of the member whose music is playing (null = nobody)
    // as DJ
    let sending = false, stateTimer = null;
    const queue = [];
    // as listener
    let djState = null, wanted = null, loadedKey = null, incoming = null, savedFx = null, loading = false;
    let stateSoon = null, fxSoon = null, fxPending = null; // throttles for slider drags
    let driftTimer = null, pingTimer = null;
    const samples = [];               // clock samples against the DJ {rtt, offset}
    let offset = 0;                   // DJ clock - our clock (ms)
    const cache = new Map();          // "djId:songId" -> { bytes, ext }

    const isDj = () => !!me && dj === me;
    const following = () => !!ws && !isDj();
    const server = () => (localStorage.getItem('mzika-sync-server') || DEFAULT_SERVER).trim();
    const allowSave = () => localStorage.getItem('mzika-sync-allow-save') !== 'no'; // DJ setting, on by default
    const can = (key, id = me) => !ws || (!!id && (id === owner || !!roles[id]?.co || !!roles[id]?.[key]));
    const status = () => app.onStatus && app.onStatus({
      inRoom: !!ws, code, members, connected: gotHello, isDj: isDj(), hasDj: !!dj,
      allowSave: allowSave(), canSave: !!savable(), owner, me,
      download: incoming && incoming.size ? incoming.got / incoming.size : null,
    });

    function wsUrl(base, c, create) {
      base = base.replace(/\/+$/, '').replace(/^http/, 'ws'); // https:// -> wss://
      if (!/^wss?:\/\//.test(base)) base = 'wss://' + base;
      return `${base}/room/${c}?role=${create ? 'host' : 'guest'}`;
    }

    function send(msg) {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
    }

    function newCode() {
      const r = crypto.getRandomValues(new Uint32Array(6));
      return Array.from(r, (n) => CODE_CHARS[n % CODE_CHARS.length]).join('');
    }

    // ---------- room ----------
    function open(c, create) {
      leave(true);
      const base = server();
      if (!base) { toast('SET THE SYNC SERVER FIRST'); app.onNeedServer && app.onNeedServer(); return; }
      let sock;
      try { sock = new WebSocket(wsUrl(base, c, create)); } catch { toast('BAD SERVER ADDRESS'); return; }
      ws = sock; code = c; gotHello = false;
      sock.binaryType = 'arraybuffer';
      sock.onmessage = (e) => { if (sock === ws) onMessage(e.data); };
      sock.onclose = () => {
        if (sock !== ws) return; // we closed it ourselves
        const connected = gotHello;
        ws = null;
        cleanup();
        toast(connected ? 'SYNC DISCONNECTED' : "CAN'T REACH THE SYNC SERVER");
      };
      if (!create) startFollowing(); // wait for the DJ's music
      status();
    }

    function leave(silent) {
      const was = !!ws;
      if (ws) { const w = ws; ws = null; try { w.close(1000); } catch { /* */ } }
      cleanup();
      if (!silent && was) toast('LEFT THE ROOM');
    }

    function cleanup() {
      clearInterval(stateTimer); clearInterval(driftTimer); clearInterval(pingTimer);
      if (following() || savedFx !== null) stopFollowing();
      clearTimeout(stateSoon); clearTimeout(fxSoon); stateSoon = fxSoon = fxPending = null;
      cancelTransfer(); offers.clear();
      me = null; owner = null; roles = {}; code = ''; members = 0; gotHello = false; dj = null;
      queue.length = 0; cache.clear();
      app.onMembers([], roles);
      status();
    }

    function onMessage(data) {
      if (typeof data !== 'string') return onBytes(data);
      let m;
      try { m = JSON.parse(data); } catch { return; }
      switch (m.t) {
        case 'error': { // refused (wrong code, room full...): hang up ourselves
          const w = ws;
          ws = null;
          try { w.close(1000); } catch { /* */ }
          cleanup();
          return toast(m.msg);
        }
        case 'hello':
          if (m.protocol !== 2) { leave(true); return toast('Update the sync server to use room permissions'); }
          gotHello = true; me = m.id; members = m.n;
          driftTimer = setInterval(() => correct(false), 1000);
          pingTimer = setInterval(() => { if (following()) ping(); }, 10000);
          return status();
        case 'roster': {
          const previous = owner;
          owner = m.owner; roles = m.roles;
          const ids = Object.keys(roles);
          if (ids.length > members) toast(`Someone joined (${ids.length} in room)`);
          members = ids.length;
          if (previous && previous !== owner) {
            stopFollowing(); dj = null;
            app.onQueue([]); offers.clear();
            if (me !== owner) startFollowing();
          }
          if (owner === me && !isDj()) takeOver();
          else if (isDj()) sendState();
          if (transfer && !can('add', transfer.source)) cancelTransfer();
          app.onMembers(ids.filter(id => id !== owner), roles);
          return status();
        }
        case 'ping':
          return send({ t: 'pong', c: m.c, h: now(), to: m.from });
        case 'pong':
          if (m.from === dj) onPong(m);
          return;
        case 'queue':
          if (m.from === owner && following()) app.onQueue(m.items);
          return;
        case 'submit':
          if (!isDj() || !can('add',m.from) || typeof m.token !== 'string' || !m.song) return;
          if (m.mode === 'play' && !(can('playback',m.from) && can('skip',m.from))) return;
          return app.onSubmit({ ...metadata(m.song), source: m.from, token: m.token, allowSave: m.allowSave !== false }, m.mode);
        case 'fetch':
          if (m.from === owner && can('add') && offers.has(m.token)) upload(m);
          return;
        case 'upload':
          if (transfer && transfer.source === m.from && transfer.x === m.x) {
            if (!Number.isSafeInteger(m.size) || m.size < 1 || m.size > 256*1024*1024) return cancelTransfer();
            transfer.size = m.size;
          }
          return;
        case 'want':
          if (isDj() && m.id === app.currentTrack()?.id && Number.isInteger(m.id)) { if (!queue.includes(m.id)) queue.push(m.id); pump(); }
          return;
        case 'cmd':
          if (isDj() && CMD_LABEL[m.action] && can(commandRight(m.action),m.from)) {
            if (m.action === 'fx') {
              if (m.fx && typeof m.fx === 'object') app.onCommand('fx', m.fx);
            } else {
              app.onCommand(m.action, Number(m.value) || 0);
              toast(`${CMD_LABEL[m.action]} (FROM THE ROOM)`);
            }
          }
          return;
        case 'state':
          if (m.from === owner) onState(m);
          return;
        case 'file':
          if (following() && m.from === dj && wanted === `${m.from}:${m.id}`) {
            incoming = { x: m.x, key: wanted, size: m.size, ext: m.ext, parts: [], got: 0 };
            status();
          }
          return;
        default:
      }
    }

    // Queue entries carry a per-room offer, never an index into another device's library.
    function metadata(t) {
      return { title: String(t.title || '').slice(0,120), artist: String(t.artist || '').slice(0,80),
        album: String(t.album || '').slice(0,80), ext: String(t.ext || '').slice(0,8), duration: Number(t.duration) || 0 };
    }
    function submit(track, mode) {
      if (!can('add') || (mode === 'play' && !(can('skip') && can('playback')))) {
        toast('Ask the host for permission'); return false;
      }
      const token = crypto.randomUUID();
      offers.set(token, track);
      if (offers.size > 200) offers.delete(offers.keys().next().value);
      send({ t: 'submit', mode, token, song: metadata(track), allowSave: allowSave() });
      return true;
    }
    function cancelTransfer() {
      if (!transfer) return;
      clearTimeout(transfer.timer);
      transfer.reject(new Error('Shared song unavailable'));
      transfer = null;
    }
    function fetchTrack(track) {
      return new Promise((resolve, reject) => {
        const x = crypto.getRandomValues(new Uint32Array(1))[0];
        transfer = { source: track.source, track, x, got: 0, parts: [], resolve, reject, timer: setTimeout(cancelTransfer, 60000) };
        send({ t:'fetch', token: track.token, to: track.source, x });
      });
    }
    async function upload(m) {
      const track = offers.get(m.token), socket = ws;
      offers.delete(m.token);
      if (track !== app.getTrack(track.id)) return send({ t:'upload', x:m.x, size:0 });
      try {
        const bytes = new Uint8Array(await invoke('track_bytes', { id: track.id }));
        if (ws !== socket || !can('add') || m.from !== owner) return;
        send({ t:'upload', x:m.x, size:bytes.length });
        await sendChunks(socket, bytes, m.x, () => can('add') && m.from === owner);
      } catch { if (ws === socket) send({ t:'upload', x:m.x, size:0 }); }
    }
    async function sendChunks(socket, bytes, x, valid) {
      for (let off = 0; off < bytes.length; off += CHUNK) {
        while (socket === ws && socket.bufferedAmount > 1_500_000 && valid()) await sleep(40);
        if (socket !== ws || !valid()) return;
        const part = bytes.subarray(off, off + CHUNK);
        const frame = new Uint8Array(4 + part.byteLength);
        new DataView(frame.buffer).setUint32(0, x);
        frame.set(part, 4);
        socket.send(frame.buffer);
      }
    }

    // ---------- DJ ----------
    // Become the DJ (the app then plays one of our songs, which everyone follows).
    function takeOver() {
      if (!ws || !gotHello) return;
      dj = me;
      if (savedFx !== null) stopFollowing();
      clearInterval(stateTimer);
      stateTimer = setInterval(() => sendState(), 4000);
      sendState();
      status();
    }

    function stateMsg() {
      const t = app.currentTrack();
      return {
        t: 'state',
        song: t ? { id: t.id, title: t.title, artist: t.artist, album: t.album, ext: t.ext, duration: t.duration } : null,
        playing: !!t && !player.paused,
        pos: player.time || 0,
        speed: player.fx.speed || 1,
        fx: { ...player.fx },          // the DJ's effects play for everyone
        allowSave: allowSave() && t?.allowSave !== false,
        at: now(),
      };
    }

    function sendState(to) {
      clearTimeout(stateSoon); stateSoon = null;
      if (!isDj() || !gotHello) return;
      const m = stateMsg();
      if (to) m.to = to;
      send(m);
    }

    // Send the songs listeners asked for, one after another, without flooding the socket.
    async function pump() {
      if (sending) return;
      sending = true;
      try {
        while (queue.length && isDj() && ws) {
          const id = queue.shift();
          const t = app.currentTrack(), socket = ws;
          if (!t || t.id !== id) continue;
          const bytes = new Uint8Array(t.bytes ? await t.bytes.arrayBuffer() : await invoke('track_bytes', { id }));
          if (socket !== ws || t !== app.currentTrack()) continue;
          const x = crypto.getRandomValues(new Uint32Array(1))[0];
          send({ t: 'file', x, id, size: bytes.byteLength, ext: t.ext });
          await sendChunks(socket, bytes, x, () => isDj() && t === app.currentTrack());
        }
      } catch {
        toast("CAN'T SEND THAT SONG");
      } finally {
        sending = false;
      }
    }

    // ---------- listener ----------
    function startFollowing() {
      if (savedFx === null) savedFx = { ...player.fx }; // ours come back when we stop following
      app.onFollowStart && app.onFollowStart();
    }

    function stopFollowing() {
      player.pause();
      djState = null; wanted = null; loadedKey = null; incoming = null; samples.length = 0;
      if (savedFx !== null) { player.setFx(savedFx); savedFx = null; app.onFxChanged && app.onFxChanged(); }
      app.onFollowEnd && app.onFollowEnd();
    }

    function onState(m) {
      if (m.from === me) return;
      const djChanged = m.from !== dj;
      dj = m.from;
      if (savedFx === null) startFollowing();
      if (djChanged) { samples.length = 0; for (let i = 0; i < 6; i++) setTimeout(ping, i * 250); }
      djState = m;
      status();
      follow();
    }

    function ping() { if (dj) send({ t: 'ping', c: now(), to: dj }); }

    function onPong(m) {
      const rtt = now() - m.c;
      samples.push({ rtt, offset: m.h - (m.c + rtt / 2) });
      if (samples.length > 12) samples.shift();
      // the fastest round trip gives the most accurate clock estimate
      offset = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
      correct(false);
    }

    const djNow = () => now() + offset;
    const target = (s) => (s.playing ? s.pos + (Math.max(0, djNow() - s.at) / 1000) * s.speed : s.pos);

    function onBytes(buf) {
      if (isDj()) {
        const f = transfer;
        if (!f?.size || buf.byteLength <= 12 || new DataView(buf).getUint32(8) !== f.x ||
            new TextDecoder().decode(new Uint8Array(buf,0,8)) !== f.source) return;
        f.got += buf.byteLength - 12;
        if (f.got > f.size) return cancelTransfer();
        f.parts.push(new Uint8Array(buf,12));
        if (f.got === f.size) {
          clearTimeout(f.timer); transfer = null;
          f.resolve({ ...f.track, source: null, id: --remoteId, bytes: new Blob(f.parts) });
        }
        return;
      }
      if (!incoming || buf.byteLength < 4) return;
      if (new DataView(buf).getUint32(0) !== incoming.x) return;
      incoming.parts.push(new Uint8Array(buf, 4));
      incoming.got += buf.byteLength - 4;
      if (incoming.got >= incoming.size) {
        cache.set(incoming.key, { bytes: new Blob(incoming.parts), ext: incoming.ext });
        while (cache.size > 6) cache.delete(cache.keys().next().value); // keep memory in check
        incoming = null;
        wanted = null;
        follow();
      }
      status();
    }

    async function follow() {
      const s = djState;
      if (!s || !following()) return;
      if (!s.song) {
        if (!player.paused) player.pause();
        loadedKey = wanted = incoming = null;
        app.onFollowSong && app.onFollowSong(null);
        return;
      }
      const key = `${s.from}:${s.song.id}`;
      if (loadedKey !== key) {
        if (!cache.has(key)) {
          if (wanted !== key) {
            wanted = key;
            incoming = null;
            player.pause();
            send({ t: 'want', id: s.song.id, to: s.from });
            app.onFollowSong && app.onFollowSong(s.song, true);
            status();
          }
          return;
        }
        if (loading) return;
        loading = true;
        try {
          const { bytes, ext } = cache.get(key);
          if (!(await player.loadBytes(bytes, ext)) || !following()) return;
          await new Promise((r) => {
            if (player.duration) return r();
            const done = () => { player.removeEventListener('loadedmetadata', done); r(); };
            player.addEventListener('loadedmetadata', done);
            setTimeout(done, 5000);
          });
          if (!following() || !djState?.song) return;
          loadedKey = key;
          app.onFollowSong && app.onFollowSong(s.song, false);
          status(); // the song can be saved now
        } finally {
          loading = false;
        }
        const latest = djState;
        if (latest && latest.song && `${latest.from}:${latest.song.id}` !== key) return follow(); // the DJ moved on meanwhile
      }
      correct(true);
    }

    function correct(force) {
      const s = djState;
      if (!following() || !s || !s.song || loadedKey !== `${s.from}:${s.song.id}` || !player.duration) return;
      const fx = s.fx ? { ...player.fx, ...s.fx } : { ...player.fx, speed: s.speed };
      if (!sameFx(fx, player.fx)) { player.setFx(fx); app.onFxChanged && app.onFxChanged(); }
      const want = target(s);
      if (s.playing) {
        if (want >= player.duration) return; // song is ending, the DJ's next state will follow
        if (force || player.paused || Math.abs(player.time - want) > DRIFT) player.time = want;
        if (player.paused) player.play().catch(() => {});
      } else {
        if (!player.paused) player.pause();
        if (Math.abs(player.time - s.pos) > DRIFT) player.time = s.pos;
      }
    }

    // The song we're listening to, if the DJ lets listeners save it: { bytes (Blob), ext, song }.
    function savable() {
      const s = djState;
      if (!following() || !s || !s.song || s.allowSave === false) return null;
      const key = `${s.from}:${s.song.id}`;
      const c = loadedKey === key && cache.get(key);
      return c ? { bytes: c.bytes, ext: c.ext, song: s.song } : null;
    }

    // Controls pressed while someone else is the DJ: their app does it, everyone follows.
    const commandRight = action => action === 'fx' ? 'fx' : ['next','prev'].includes(action) ? 'skip' : 'playback';
    function command(action, value = 0) {
      if (!following() || !can(commandRight(action))) return false;
      send({ t: 'cmd', action, value, to: dj });
      return true;
    }

    // FX changed while someone else is the DJ: apply it here right away and send it to the
    // DJ's app (at most every 100 ms while a slider is dragged), which plays it for everyone.
    function fxCommand(changes) {
      if (!following()) return false;
      if (!can('fx')) return true;
      player.setFx(changes);
      fxPending = { ...(fxPending || {}), ...changes };
      if (!fxSoon) fxSoon = setTimeout(() => {
        fxSoon = null;
        if (fxPending && following()) send({ t: 'cmd', action: 'fx', fx: fxPending, to: dj });
        fxPending = null;
      }, 100);
      return true;
    }

    // Something changed on the DJ's side: tell the room (FX slider drags are bundled).
    function changed(soon) {
      if (!isDj()) return;
      if (!soon) return sendState();
      if (!stateSoon) stateSoon = setTimeout(sendState, 100);
    }

    return {
      host: () => open(newCode(), true),
      join: (c) => {
        c = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (c.length < 4) return toast('TYPE THE ROOM CODE');
        open(c, false);
      },
      leave: () => leave(false),
      command, can, submit, fetchTrack, cancelTransfer,
      setRole: (to, key, enabled) => { if (isDj()) send({t:'role', to, key, enabled}); },
      publishQueue: items => send({ t:'queue', items: items.map(t => ({ title:String(t.title).slice(0,70), artist:String(t.artist).slice(0,30) })) }),
      changed,
      fxCommand,
      ownFx: () => savedFx || player.fx, // what to save as "my FX" (not the DJ's)
      savable,
      allowSave,
      setAllowSave: (on) => { localStorage.setItem('mzika-sync-allow-save', on ? 'yes' : 'no'); sendState(); status(); },
      inRoom: () => !!ws,
      following,
      isDj,
      server,
      setServer: (v) => localStorage.setItem('mzika-sync-server', String(v || '').trim()),
    };
  };
})();
