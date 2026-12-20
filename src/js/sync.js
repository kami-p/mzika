// Synced listening: people in a room hear the same song at the same moment, from anywhere.
//
// One member is the DJ: their app plays from its own library, streams the song to the
// others (kept in memory, never saved) and tells them where it is (play / pause / position).
// Anyone can control the music: play/pause, seek and next/previous are sent to the DJ's app,
// which does it and everyone follows. Picking a song from your own library makes you the DJ.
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
    let ws = null, me = null, code = '', members = 0, gotHello = false, creating = false;
    let dj = null;                    // id of the member whose music is playing (null = nobody)
    let epoch = 0;                    // goes up each time someone takes over; the highest wins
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
    const following = () => !!dj && dj !== me;
    const server = () => (localStorage.getItem('mzika-sync-server') || DEFAULT_SERVER).trim();
    const allowSave = () => localStorage.getItem('mzika-sync-allow-save') !== 'no'; // DJ setting, on by default
    const status = () => app.onStatus && app.onStatus({
      inRoom: !!ws, code, members, connected: gotHello, isDj: isDj(), hasDj: !!dj,
      allowSave: allowSave(), canSave: !!savable(),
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
      ws = sock; code = c; creating = create; gotHello = false;
      sock.binaryType = 'arraybuffer';
      sock.onmessage = (e) => { if (sock === ws) onMessage(e.data); };
      sock.onclose = () => {
        if (sock !== ws) return; // we closed it ourselves
        ws = null;
        cleanup();
        toast(gotHello ? 'SYNC DISCONNECTED' : "CAN'T REACH THE SYNC SERVER");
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
      me = null; code = ''; members = 0; gotHello = false; dj = null; epoch = 0;
      queue.length = 0; cache.clear();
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
          gotHello = true; me = m.id; members = m.n;
          driftTimer = setInterval(() => correct(false), 1000);
          pingTimer = setInterval(() => { if (following()) ping(); }, 10000);
          if (creating) takeOver();
          return status();
        case 'join':
          members = m.n;
          toast(`SOMEONE JOINED (${m.n} IN THE ROOM)`);
          if (isDj()) sendState(m.from);
          return status();
        case 'leave':
          members = m.n;
          if (m.from === dj) { // the DJ left: music stops until someone plays a song
            dj = null;
            djState = null;
            player.pause();
            app.onFollowSong && app.onFollowSong(null);
            toast('THE DJ LEFT. PLAY A SONG TO TAKE OVER');
          }
          return status();
        case 'ping':
          return send({ t: 'pong', c: m.c, h: now(), to: m.from });
        case 'pong':
          if (m.from === dj) onPong(m);
          return;
        case 'want':
          if (isDj() && Number.isInteger(m.id)) { if (!queue.includes(m.id)) queue.push(m.id); pump(); }
          return;
        case 'cmd':
          if (isDj() && CMD_LABEL[m.action]) {
            if (m.action === 'fx') {
              if (m.fx && typeof m.fx === 'object') app.onCommand('fx', m.fx);
            } else {
              app.onCommand(m.action, Number(m.value) || 0);
              toast(`${CMD_LABEL[m.action]} (FROM THE ROOM)`);
            }
          }
          return;
        case 'state':
          return onState(m);
        case 'file':
          if (following() && m.from === dj && wanted === `${m.from}:${m.id}`) {
            incoming = { x: m.x, key: wanted, size: m.size, ext: m.ext, parts: [], got: 0 };
            status();
          }
          return;
        default:
      }
    }

    // ---------- DJ ----------
    // Become the DJ (the app then plays one of our songs, which everyone follows).
    function takeOver() {
      if (!ws || !gotHello) return;
      const wasFollowing = following();
      epoch += 1;
      dj = me;
      if (wasFollowing || savedFx !== null) stopFollowing();
      clearInterval(stateTimer);
      stateTimer = setInterval(() => sendState(), 4000);
      sendState();
      status();
    }

    function stateMsg() {
      const t = app.currentTrack();
      return {
        t: 'state', epoch,
        song: t ? { id: t.id, title: t.title, artist: t.artist, album: t.album, ext: t.ext, duration: t.duration } : null,
        playing: !!t && !player.paused,
        pos: player.time || 0,
        speed: player.fx.speed || 1,
        fx: { ...player.fx },          // the DJ's effects play for everyone
        allowSave: allowSave(),        // may listeners save the song?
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
          const t = app.getTrack(id);
          if (!t) continue;
          const bytes = new Uint8Array(await invoke('track_bytes', { id }));
          const x = crypto.getRandomValues(new Uint32Array(1))[0];
          send({ t: 'file', x, id, size: bytes.byteLength, ext: t.ext });
          for (let off = 0; off < bytes.byteLength; off += CHUNK) {
            while (ws && ws.bufferedAmount > 1_500_000) await sleep(40);
            if (!ws || !isDj()) return;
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
      // the newest takeover wins; on a tie, the larger id (same answer on every device)
      const newer = m.epoch > epoch || (m.epoch === epoch && (dj === null || m.from === dj || m.from > dj));
      if (!newer) return;
      const djChanged = m.from !== dj;
      const wasDj = isDj();
      epoch = m.epoch;
      dj = m.from;
      if (wasDj) { clearInterval(stateTimer); queue.length = 0; toast('SOMEONE ELSE IS THE DJ NOW'); }
      if (wasDj || savedFx === null) startFollowing();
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
    function command(action, value = 0) {
      if (!following()) return false;
      send({ t: 'cmd', action, value, to: dj });
      return true;
    }

    // FX changed while someone else is the DJ: apply it here right away and send it to the
    // DJ's app (at most every 100 ms while a slider is dragged), which plays it for everyone.
    function fxCommand(changes) {
      if (!following()) return false;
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
      takeOver,
      command,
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
