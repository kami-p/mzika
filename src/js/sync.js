// Synced listening: one device hosts a room, others join with its code and hear the
// same song at the same moment, from anywhere. Everything goes through a tiny relay
// (sync-server/, Cloudflare Workers). The host streams the song file to listeners;
// they keep it in memory only (never saved) and follow the host's play/pause/seek.
(() => {
  // Your relay address after `npx wrangler deploy` in sync-server/ (can also be set in the SYNC tab).
  const DEFAULT_SERVER = 'https://mzika-sync.kami-p.workers.dev';

  const CHUNK = 192 * 1024;          // song bytes per WebSocket message
  const DRIFT = 0.25;                // seconds of drift we put up with before seeking
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
  const now = () => performance.timeOrigin + performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  window.createSync = function createSync(app) {
    const { player, invoke, toast } = app;
    let ws = null, role = null, code = '', listeners = 0, gotHello = false, refusal = '';
    // host
    let xfer = 0, sending = false, stateTimer = null;
    const queue = [];
    // listener
    let hostState = null, wanted = null, loadedId = null, incoming = null, savedSpeed = null;
    let driftTimer = null, pingTimer = null;
    const samples = [];               // clock samples {rtt, offset}
    let offset = 0;                   // host clock - our clock (ms)
    const cache = new Map();          // host song id -> { bytes, ext }

    const server = () => (localStorage.getItem('mzika-sync-server') || DEFAULT_SERVER).trim();
    const status = () => app.onStatus && app.onStatus({ role, code, listeners, connected: gotHello, download: incoming && incoming.size ? incoming.got / incoming.size : null });

    function wsUrl(base, c, r) {
      base = base.replace(/\/+$/, '').replace(/^http/, 'ws'); // https:// -> wss://
      if (!/^wss?:\/\//.test(base)) base = 'wss://' + base;
      return `${base}/room/${c}?role=${r}`;
    }

    function send(msg) {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
    }

    function newCode() {
      const r = crypto.getRandomValues(new Uint32Array(6));
      return Array.from(r, (n) => CODE_CHARS[n % CODE_CHARS.length]).join('');
    }

    function open(c, r) {
      leave(true);
      const base = server();
      if (!base) { toast('SET THE SYNC SERVER FIRST'); app.onNeedServer && app.onNeedServer(); return; }
      let sock;
      try { sock = new WebSocket(wsUrl(base, c, r)); } catch { toast('BAD SERVER ADDRESS'); return; }
      ws = sock; role = r; code = c; gotHello = false; refusal = '';
      sock.binaryType = 'arraybuffer';
      sock.onmessage = (e) => { if (sock === ws) onMessage(e.data); };
      sock.onclose = () => {
        if (sock !== ws) return; // we closed it ourselves
        const was = role;
        ws = null;
        cleanup(was);
        toast(refusal || (gotHello ? 'SYNC DISCONNECTED' : "CAN'T REACH THE SYNC SERVER"));
      };
      if (r === 'guest') {
        savedSpeed = player.fx.speed;
        app.onGuestStart && app.onGuestStart();
      }
      status();
    }

    function leave(silent) {
      const was = role;
      if (ws) { const w = ws; ws = null; try { w.close(1000); } catch { /* */ } }
      cleanup(was);
      if (!silent && was) toast(was === 'host' ? 'ROOM CLOSED' : 'LEFT THE ROOM');
    }

    function cleanup(was) {
      clearInterval(stateTimer); clearInterval(driftTimer); clearInterval(pingTimer);
      role = null; code = ''; listeners = 0; gotHello = false;
      hostState = null; wanted = null; incoming = null; queue.length = 0; samples.length = 0;
      if (was === 'guest') {
        player.pause();
        loadedId = null;
        cache.clear();
        if (savedSpeed !== null) { player.setFx({ speed: savedSpeed }); savedSpeed = null; app.onFxChanged && app.onFxChanged(); }
        app.onGuestEnd && app.onGuestEnd();
      }
      status();
    }

    function onMessage(data) {
      if (typeof data !== 'string') return onBytes(data);
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m.t === 'error') { // refused (wrong code, room full...): hang up ourselves
        const was = role, w = ws;
        ws = null;
        try { w.close(1000); } catch { /* */ }
        cleanup(was);
        return toast(m.msg);
      }
      if (m.t === 'hello') {
        gotHello = true;
        if (role === 'host') {
          stateTimer = setInterval(() => sendState(), 4000);
          sendState();
        } else {
          for (let i = 0; i < 6; i++) setTimeout(ping, i * 250);
          pingTimer = setInterval(ping, 10000);
          driftTimer = setInterval(() => correct(false), 1000);
        }
        return status();
      }
      if (role === 'host') {
        if (m.t === 'join') { listeners = m.n; toast(`SOMEONE JOINED (${m.n} LISTENING)`); sendState(m.from); status(); }
        else if (m.t === 'leave') { listeners = m.n; status(); }
        else if (m.t === 'ping') send({ t: 'pong', c: m.c, h: now(), to: m.from });
        else if (m.t === 'want' && Number.isInteger(m.id)) { if (!queue.includes(m.id)) queue.push(m.id); pump(); }
      } else if (role === 'guest') {
        if (m.t === 'pong') onPong(m);
        else if (m.t === 'state') { hostState = m; follow(); }
        else if (m.t === 'file' && m.id === wanted && !cache.has(m.id)) {
          incoming = { x: m.x, id: m.id, size: m.size, ext: m.ext, parts: [], got: 0 };
          status();
        } else if (m.t === 'end') { refusal = 'THE HOST ENDED THE SESSION'; }
      }
    }

    // ---------- host ----------
    function stateMsg() {
      const t = app.currentTrack();
      return {
        t: 'state',
        song: t ? { id: t.id, title: t.title, artist: t.artist, album: t.album, ext: t.ext, duration: t.duration } : null,
        playing: !!t && !player.paused,
        pos: player.time || 0,
        speed: player.fx.speed || 1,
        at: now(),
      };
    }

    function sendState(to) {
      if (role !== 'host' || !gotHello) return;
      const m = stateMsg();
      if (to) m.to = to;
      send(m);
    }

    // Send the songs listeners asked for, one after another, without flooding the socket.
    async function pump() {
      if (sending) return;
      sending = true;
      try {
        while (queue.length && role === 'host' && ws) {
          const id = queue.shift();
          const t = app.getTrack(id);
          if (!t) continue;
          const bytes = new Uint8Array(await invoke('track_bytes', { id }));
          const x = ++xfer;
          send({ t: 'file', x, id, size: bytes.byteLength, ext: t.ext });
          for (let off = 0; off < bytes.byteLength; off += CHUNK) {
            while (ws && ws.bufferedAmount > 1_500_000) await sleep(40);
            if (!ws || role !== 'host') return;
            const part = bytes.subarray(off, off + CHUNK);
            const frame = new Uint8Array(4 + part.byteLength);
            new DataView(frame.buffer).setUint32(0, x);
            frame.set(part, 4);
            ws.send(frame.buffer);
          }
        }
      } catch {
        toast("CAN'T SEND THAT SONG");
      } finally {
        sending = false;
      }
    }

    // ---------- listener ----------
    function ping() { send({ t: 'ping', c: now() }); }

    function onPong(m) {
      const t = now();
      const rtt = t - m.c;
      samples.push({ rtt, offset: m.h - (m.c + rtt / 2) });
      if (samples.length > 12) samples.shift();
      // the fastest round trip gives the most accurate clock estimate
      offset = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
      correct(false);
    }

    const hostNow = () => now() + offset;
    const target = (s) => (s.playing ? s.pos + (Math.max(0, hostNow() - s.at) / 1000) * s.speed : s.pos);

    function onBytes(buf) {
      if (!incoming || buf.byteLength < 4) return;
      if (new DataView(buf).getUint32(0) !== incoming.x) return;
      incoming.parts.push(new Uint8Array(buf, 4));
      incoming.got += buf.byteLength - 4;
      if (incoming.got >= incoming.size) {
        cache.set(incoming.id, { bytes: new Blob(incoming.parts), ext: incoming.ext });
        while (cache.size > 6) cache.delete(cache.keys().next().value); // keep memory in check
        incoming = null;
        wanted = null;
        follow();
      }
      status();
    }

    let loading = false;
    async function follow() {
      const s = hostState;
      if (!s || role !== 'guest') return;
      if (!s.song) {
        if (!player.paused) player.pause();
        app.onGuestSong && app.onGuestSong(null);
        return;
      }
      const id = s.song.id;
      if (loadedId !== id) {
        if (!cache.has(id)) {
          if (wanted !== id) {
            wanted = id;
            incoming = null;
            player.pause();
            send({ t: 'want', id });
            app.onGuestSong && app.onGuestSong(s.song, true);
            status();
          }
          return;
        }
        if (loading) return;
        loading = true;
        try {
          const { bytes, ext } = cache.get(id);
          if (!(await player.loadBytes(bytes, ext)) || role !== 'guest') return;
          await new Promise((r) => {
            if (player.duration) return r();
            const done = () => { player.removeEventListener('loadedmetadata', done); r(); };
            player.addEventListener('loadedmetadata', done);
            setTimeout(done, 5000);
          });
          loadedId = id;
          app.onGuestSong && app.onGuestSong(s.song, false);
        } finally {
          loading = false;
        }
        if (hostState && hostState.song && hostState.song.id !== id) return follow(); // host moved on meanwhile
      }
      correct(true);
    }

    function correct(force) {
      const s = hostState;
      if (role !== 'guest' || !s || !s.song || loadedId !== s.song.id || !player.duration) return;
      if (player.fx.speed !== s.speed) { player.setFx({ speed: s.speed }); app.onFxChanged && app.onFxChanged(); }
      const want = target(s);
      if (s.playing) {
        if (want >= player.duration) return; // song is ending, the host's next state will follow
        if (force || player.paused || Math.abs(player.time - want) > DRIFT) player.time = want;
        if (player.paused) player.play().catch(() => {});
      } else {
        if (!player.paused) player.pause();
        if (Math.abs(player.time - s.pos) > DRIFT) player.time = s.pos;
      }
    }

    return {
      host: () => open(newCode(), 'host'),
      join: (c) => {
        c = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (c.length < 4) return toast('TYPE THE ROOM CODE');
        open(c, 'guest');
      },
      leave: () => leave(false),
      hostChanged: () => sendState(),
      isGuest: () => role === 'guest',
      isActive: () => role !== null,
      server,
      setServer: (v) => localStorage.setItem('mzika-sync-server', String(v || '').trim()),
    };
  };
})();
