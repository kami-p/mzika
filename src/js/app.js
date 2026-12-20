// Mzika UI: library, playlist, controls, keyboard shortcuts, render loop.
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const $ = (id) => document.getElementById(id);

  const player = new window.Player(invoke);
  // On Android there's no folder picker and no drag & drop: the app scans the phone's music folders.
  const isAndroid = /Android/i.test(navigator.userAgent);
  if (isAndroid) document.body.classList.add('android');
  const canvas = $('vis');
  const ctx = canvas.getContext('2d');

  const saved = JSON.parse(localStorage.getItem('mzika') || '{}');
  const state = {
    tracks: [],
    order: [],           // play order (track ids), shuffled or not
    current: null,       // id of the loaded track
    shuffle: !!saved.shuffle,
    repeat: saved.repeat || 'off', // off | all | one
    vis: Visualizers.names.includes(saved.vis) ? saved.vis : 'BARS',
    theme: Visualizers.palettes.includes(saved.theme) ? saved.theme : 'arcade',
    filter: '',
    seeking: false,
    simple: !!saved.simple, // list mode: no visualizer
  };
  player.volume = saved.volume ?? 0.8;

  const persist = () => localStorage.setItem('mzika', JSON.stringify({
    shuffle: state.shuffle, repeat: state.repeat, vis: state.vis, theme: state.theme, volume: player.volume,
    fx: sync ? sync.ownFx() : player.fx, // not the DJ's FX while listening along
    simple: state.simple,
  }));

  // ---------- helpers ----------
  const fmt = (s) => {
    if (!Number.isFinite(s) || s <= 0) return '0:00';
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  };
  const byId = (id) => state.tracks.find((t) => t.id === id);
  // synced listening (sync.js): while someone else is the DJ, our controls are sent to their app
  let sync = null;
  let djSong = null; // the DJ's song while we listen along
  const isGuest = () => !!(sync && sync.following());
  let toastTimer;
  // toast(msg) or toast(msg, { label: 'UNDO', fn }) for a toast with a button
  function toast(msg, action) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('has-action', !!action);
    if (action) {
      const b = document.createElement('button');
      b.className = 'toast-btn';
      b.textContent = action.label;
      b.onclick = () => { el.classList.remove('show'); action.fn(); };
      el.append(' ', b);
    }
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), action ? 4500 : 2600);
  }
  // Slider fill: from the left for normal sliders, from the centre for bipolar ones (pitch, EQ).
  const setFill = (input) => {
    const min = +input.min || 0, max = +input.max, v = +input.value;
    const pos = ((v - min) / (max - min)) * 100;
    input.style.setProperty('--fill', `${pos}%`);
    if (input.classList.contains('bipolar')) {
      input.style.setProperty('--from', `${Math.min(pos, 50)}%`);
      input.style.setProperty('--width', `${Math.abs(pos - 50)}%`);
    }
  };

  // ---------- library ----------
  function addTracks(list) {
    const known = new Set(state.tracks.map((t) => t.id));
    const fresh = list.filter((t) => !known.has(t.id));
    state.tracks.push(...fresh);
    rebuildOrder();
    renderPlaylist();
    return fresh.length;
  }

  function rebuildOrder() {
    const ids = state.tracks.map((t) => t.id);
    if (state.shuffle) {
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      if (state.current !== null) { // keep the current song first so "next" doesn't repeat it
        ids.splice(ids.indexOf(state.current), 1);
        ids.unshift(state.current);
      }
    }
    state.order = ids;
  }

  function renderPlaylist() {
    const ol = $('playlist');
    const q = state.filter.toLowerCase();
    const shown = state.tracks.filter((t) =>
      !q || `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(q));
    const frag = document.createDocumentFragment();
    for (const t of shown) {
      const li = document.createElement('li');
      li.dataset.id = t.id;
      if (t.id === state.current) li.className = 'current';
      const mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = t.id === state.current ? '♪' : '';
      const info = document.createElement('span');
      info.className = 't';
      info.textContent = t.title;
      if (t.artist) {
        const small = document.createElement('small');
        small.textContent = t.artist;
        info.append(small);
      }
      const dur = document.createElement('span');
      dur.className = 'd';
      dur.textContent = fmt(t.duration);
      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = '✕';
      del.title = 'Remove from list';
      li.append(mark, info, dur, del);
      frag.append(li);
    }
    ol.replaceChildren(frag);
    $('count').textContent = q ? `${shown.length}/${state.tracks.length}` : String(state.tracks.length);
    document.body.classList.toggle('has-tracks', state.tracks.length > 0);
  }

  // ---------- remove a single song (from the list only, the file stays on disk) ----------
  function removeTrack(id) {
    const track = byId(id);
    if (!track) return;
    if (id === state.current) {
      if (!player.paused && state.order.length > 1) step(1);
      else {
        player.pause();
        state.current = null;
        $('np-title').textContent = 'NO TAPE';
        $('np-artist').textContent = '—';
        mediaPush();
      }
    }
    state.tracks = state.tracks.filter((t) => t.id !== id);
    state.order = state.order.filter((x) => x !== id);
    renderPlaylist();
    invoke('remove_track', { id }).catch(() => {});
    toast(`REMOVED: ${track.title.slice(0, 28)}`, {
      label: 'UNDO',
      fn: async () => {
        await invoke('restore_track', { id }).catch(() => {});
        if (byId(id)) return;
        state.tracks.push(track);
        state.tracks.sort((a, b) => a.id - b.id);
        rebuildOrder();
        renderPlaylist();
      },
    });
  }

  let pressTimer = null, pressedId = null, suppressClick = false;
  const list = $('playlist');
  list.addEventListener('click', (e) => {
    if (suppressClick) { suppressClick = false; return; }
    const li = e.target.closest('li');
    if (!li) return;
    if (e.target.closest('.del')) removeTrack(Number(li.dataset.id));
    else playTrack(Number(li.dataset.id));
  });
  // desktop: right-click a song
  list.addEventListener('contextmenu', (e) => {
    const li = e.target.closest('li');
    if (!li) return;
    e.preventDefault();
    if (pressedId === Number(li.dataset.id)) return; // the long-press already handled it
    removeTrack(Number(li.dataset.id));
  });
  // phone: long-press a song
  list.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('li');
    if (!li || e.pointerType === 'mouse' || e.target.closest('.del')) return;
    clearTimeout(pressTimer);
    pressedId = null;
    pressTimer = setTimeout(() => {
      pressedId = Number(li.dataset.id);
      suppressClick = true;
      navigator.vibrate?.(30);
      removeTrack(pressedId);
      setTimeout(() => { pressedId = null; suppressClick = false; }, 600);
    }, 550);
  });
  const cancelPress = () => clearTimeout(pressTimer);
  list.addEventListener('pointerup', cancelPress);
  list.addEventListener('pointercancel', cancelPress);
  list.addEventListener('pointermove', (e) => { if (Math.abs(e.movementX) + Math.abs(e.movementY) > 6) cancelPress(); });
  list.addEventListener('scroll', cancelPress);

  // ---------- playback ----------
  let coverUrl = null;
  async function showCover(track) {
    const box = $('cover');
    box.classList.remove('has-art');
    box.style.backgroundImage = '';
    try {
      const bytes = await invoke('track_cover', { id: track.id });
      if (state.current !== track.id) return;
      mediaCover(track, bytes);
      if (!bytes || !bytes.byteLength) return;
      if (coverUrl) URL.revokeObjectURL(coverUrl);
      coverUrl = URL.createObjectURL(new Blob([bytes]));
      box.style.backgroundImage = `url("${coverUrl}")`;
      box.classList.add('has-art');
      updateMediaSession(track, coverUrl);
    } catch { /* no cover is fine */ }
  }

  async function playTrack(id) {
    const track = byId(id);
    if (!track) return;
    if (sync && sync.inRoom() && !sync.isDj()) { // picking one of our songs in a room = we're the DJ now
      sync.takeOver();
      toast("YOU'RE THE DJ NOW");
    }
    state.current = id;
    $('np-title').textContent = track.title;
    $('np-artist').textContent = [track.artist, track.album].filter(Boolean).join(' · ') || '—';
    $('t-dur').textContent = fmt(track.duration);
    renderPlaylist();
    document.querySelector('#playlist li.current')?.scrollIntoView({ block: 'nearest' });
    try {
      if (!(await player.load(track))) return; // a newer click won
      await player.play();
      updateMediaSession(track);
      showCover(track);
    } catch (err) {
      toast(`CAN'T PLAY: ${String(err).slice(0, 60)}`);
    }
  }

  function step(dir, auto = false) {
    if (isGuest()) return auto ? undefined : sync.command(dir > 0 ? 'next' : 'prev');
    if (!state.order.length) return;
    if (state.current === null) return playTrack(state.order[0]);
    // "previous" restarts the song if we're more than 3 seconds in, like real players
    if (dir < 0 && player.time > 3) { player.time = 0; return; }
    let i = state.order.indexOf(state.current) + dir;
    if (i >= state.order.length || i < 0) {
      if (auto && state.repeat === 'off') { player.pause(); player.time = 0; return; }
      i = (i + state.order.length) % state.order.length;
    }
    playTrack(state.order[i]);
  }

  async function togglePlay() {
    if (isGuest()) return sync.command('toggle');
    if (!state.tracks.length) return;
    if (!player.hasSource) return step(1);
    if (player.paused) await player.play().catch((e) => toast(String(e)));
    else player.pause();
  }

  player.addEventListener('play', () => { $('btn-play').textContent = '❚❚'; });
  player.addEventListener('pause', () => { $('btn-play').textContent = '▶'; });
  player.addEventListener('ended', () => {
    if (isGuest()) return; // the DJ's app decides what's next
    if (state.repeat === 'one') { player.time = 0; player.play(); }
    else step(1, true);
  });
  player.addEventListener('loadedmetadata', () => { $('t-dur').textContent = fmt(player.duration); });
  player.addEventListener('error', () => { if (player.hasSource) toast("CAN'T DECODE THIS FILE"); });

  // ---------- OS media keys & overlay ----------
  function updateMediaSession(track, art) {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title, artist: track.artist, album: track.album,
      artwork: art ? [{ src: art }] : [],
    });
  }
  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', togglePlay);
    ms.setActionHandler('pause', togglePlay);
    ms.setActionHandler('previoustrack', () => step(-1));
    ms.setActionHandler('nexttrack', () => step(1));
  }

  // Android: music controls in the notification bar / lock screen / headphones (MediaControls.kt)
  const androidMedia = isAndroid && window.MzikaAndroid && window.MzikaAndroid.mediaUpdate ? window.MzikaAndroid : null;
  function mediaPush() {
    if (!androidMedia) return;
    const t = isGuest() ? djSong : state.current !== null ? byId(state.current) : null;
    androidMedia.mediaUpdate(
      t ? t.title : '', t ? [t.artist, t.album].filter(Boolean).join(' · ') : '',
      !!t && !player.paused, player.duration || (t ? t.duration : 0), player.time || 0, player.fx.speed || 1,
    );
  }
  function mediaCover(track, bytes) {
    if (!androidMedia) return;
    let b64 = '';
    if (bytes && bytes.byteLength) {
      const u8 = new Uint8Array(bytes);
      let bin = '';
      for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      b64 = btoa(bin);
    }
    androidMedia.mediaCover(track.title, b64);
  }
  if (androidMedia) {
    for (const ev of ['play', 'pause', 'loadedmetadata', 'seeked', 'ratechange']) player.addEventListener(ev, mediaPush);
    window.__mzikaMedia = (action, value) => {
      if (isGuest()) { // send it to the DJ's app
        if (action === 'play' || action === 'pause') sync.command('toggle');
        else if (action === 'next' || action === 'prev') sync.command(action);
        else if (action === 'seek') sync.command('seek', value);
        return;
      }
      if (action === 'play') { if (player.paused) togglePlay(); }
      else if (action === 'pause') { if (!player.paused) player.pause(); }
      else if (action === 'next') step(1);
      else if (action === 'prev') step(-1);
      else if (action === 'seek') { player.time = value; mediaPush(); }
    };
  }

  // ---------- synced listening ----------
  sync = window.createSync({
    player, invoke, toast,
    getTrack: byId,
    currentTrack: () => (state.current !== null ? byId(state.current) : null),
    onFxChanged: () => renderFx(),
    onNeedServer: () => { showPanel('sync'); $('sync-server-box').open = true; $('sync-server').focus(); },
    // someone else is the DJ: stop our own music, show theirs
    onFollowStart: () => {
      player.pause();
      state.current = null;
      renderPlaylist();
    },
    onFollowSong: (song, downloading) => {
      djSong = song;
      if (!song) { // nothing playing (or the DJ left): drop their song
        player.audio.removeAttribute('src');
        player.audio.load();
      }
      $('np-title').textContent = song ? song.title : 'WAITING FOR MUSIC…';
      $('np-artist').textContent = song ? (downloading ? 'DOWNLOADING…' : [song.artist, song.album].filter(Boolean).join(' · ') || '—') : '—';
      $('t-dur').textContent = fmt(song ? song.duration : 0);
      $('cover').classList.remove('has-art');
      $('cover').style.backgroundImage = '';
      mediaPush();
    },
    onFollowEnd: () => {
      djSong = null;
      player.audio.removeAttribute('src'); // drop the DJ's song
      player.audio.load();
      $('np-title').textContent = 'NO TAPE';
      $('np-artist').textContent = '—';
      $('t-dur').textContent = '0:00';
      mediaPush();
    },
    // we're the DJ and someone in the room pressed a control
    onCommand: (action, value) => {
      if (action === 'toggle') togglePlay();
      else if (action === 'next') step(1);
      else if (action === 'prev') step(-1);
      else if (action === 'seek') player.time = value;
      else if (action === 'fx') { // only known effects, within the sliders' ranges
        const changes = {};
        for (const [k, v] of Object.entries(value)) {
          if (k === 'vinyl') changes.vinyl = !!v;
          else if (k in window.Player.defaultFx && Number.isFinite(+v)) {
            const input = document.querySelector(`[data-fx="${k}"]`);
            changes[k] = input ? Math.min(+input.max, Math.max(+input.min, +v)) : +v;
          }
        }
        setFx(changes);
      }
    },
    onStatus: (st) => {
      $('side').classList.toggle('sync-active', st.inRoom);
      if (!st.inRoom) $('btn-save').hidden = true;
      $('sync-off').hidden = st.inRoom;
      $('sync-on').hidden = !st.inRoom;
      if (!st.inRoom) return;
      $('sync-code-big').textContent = st.code;
      $('sync-role').textContent = !st.connected ? 'ROOM' : st.isDj ? "YOU'RE THE DJ" : st.hasDj ? 'LISTENING ALONG' : 'NO DJ RIGHT NOW';
      const others = Math.max(0, st.members - 1);
      $('sync-info').textContent = !st.connected ? 'CONNECTING…'
        : !others ? 'SEND THIS CODE TO A FRIEND. THEY TYPE IT IN SYNC → JOIN.'
        : st.isDj ? `${others} LISTENING WITH YOU, WITH YOUR FX. THEY CAN PAUSE, SKIP, CHANGE FX OR PLAY THEIR OWN SONGS TOO.`
        : st.hasDj ? 'PLAY / PAUSE / NEXT / SEEK AND FX CONTROL THE ROOM. PICK A SONG IN YOUR LIBRARY TO BE THE DJ.'
        : 'PICK A SONG IN YOUR LIBRARY TO BE THE DJ.';
      $('btn-sync-save').hidden = $('btn-save').hidden = !st.canSave;
      $('sync-allow-save-row').hidden = !st.isDj;
      $('sync-allow-save').checked = st.allowSave;
      $('sync-bar').hidden = st.download === null;
      if (st.download !== null) $('sync-bar').firstElementChild.style.width = `${Math.round(st.download * 100)}%`;
    },
  });
  for (const ev of ['play', 'pause', 'seeked', 'ratechange', 'loadedmetadata']) player.addEventListener(ev, () => sync.changed());
  $('btn-sync-host').onclick = () => sync.host();
  $('btn-sync-join').onclick = () => sync.join($('sync-code').value);
  $('sync-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') sync.join($('sync-code').value); });
  $('btn-sync-leave').onclick = () => sync.leave();
  $('sync-allow-save').onchange = (e) => {
    sync.setAllowSave(e.target.checked);
    toast(e.target.checked ? 'LISTENERS CAN SAVE YOUR SONGS' : 'SAVING TURNED OFF');
  };
  // save the DJ's song on this device (the file is already here: that's how it plays)
  let savingSong = false;
  async function saveSong() {
    const s = sync.savable();
    if (!s) return toast(isGuest() ? 'THE DJ TURNED SAVING OFF' : 'NOTHING TO SAVE');
    if (savingSong) return;
    savingSong = true;
    try {
      const name = [s.song.artist, s.song.title].filter(Boolean).join(' - ') || 'song';
      const bytes = new Uint8Array(await s.bytes.arrayBuffer());
      const res = await invoke('save_song', bytes, { headers: { 'x-name': encodeURIComponent(name), 'x-ext': s.ext } });
      if (!res) return; // cancelled
      if (res.track) addTracks([res.track]);
      toast(res.track ? 'SAVED TO YOUR LIBRARY' : 'SAVED (ALREADY IN YOUR LIBRARY)');
    } catch (err) {
      toast(String(err).toUpperCase().slice(0, 80));
    } finally {
      savingSong = false;
    }
  }
  $('btn-sync-save').onclick = saveSong;
  $('btn-save').onclick = saveSong;
  $('btn-sync-copy').onclick = async () => {
    try { await navigator.clipboard.writeText($('sync-code-big').textContent); toast('CODE COPIED'); }
    catch { toast('CODE: ' + $('sync-code-big').textContent); }
  };
  $('sync-server').value = sync.server();
  $('sync-server').addEventListener('change', (e) => { sync.setServer(e.target.value); toast('SYNC SERVER SAVED'); });

  // ---------- controls ----------
  $('btn-play').onclick = togglePlay;
  $('btn-next').onclick = () => step(1);
  $('btn-prev').onclick = () => step(-1);

  function setShuffle(on) {
    state.shuffle = on;
    $('btn-shuffle').classList.toggle('on', on);
    rebuildOrder();
    persist();
  }
  $('btn-shuffle').onclick = () => { setShuffle(!state.shuffle); toast(state.shuffle ? 'SHUFFLE ON' : 'SHUFFLE OFF'); };

  function setRepeat(mode) {
    state.repeat = mode;
    $('btn-repeat').textContent = `REP: ${mode.toUpperCase()}`;
    $('btn-repeat').classList.toggle('on', mode !== 'off');
    persist();
  }
  $('btn-repeat').onclick = () => setRepeat({ off: 'all', all: 'one', one: 'off' }[state.repeat]);

  function setVis(name) {
    state.vis = name;
    $('btn-vis').textContent = `VIS: ${name}`;
    persist();
  }
  const nextVis = () => {
    const n = Visualizers.names;
    setVis(n[(n.indexOf(state.vis) + 1) % n.length]);
  };
  $('btn-vis').onclick = nextVis;

  function setTheme(name) {
    state.theme = name;
    document.body.className = document.body.className.replace(/theme-\w+/, `theme-${name}`);
    persist();
  }
  const nextTheme = () => {
    const p = Visualizers.palettes;
    setTheme(p[(p.indexOf(state.theme) + 1) % p.length]);
    toast(`THEME: ${state.theme.toUpperCase()}`);
  };
  $('btn-theme').onclick = nextTheme;

  const toggleFull = () => { if (!state.simple) document.body.classList.toggle('full'); };
  $('btn-full').onclick = toggleFull;

  // List mode: just the player, the music list and FX (handy on phones, saves battery too).
  function setSimple(on) {
    state.simple = on;
    document.body.classList.toggle('simple', on);
    if (on) document.body.classList.remove('full');
    $('btn-mode').textContent = on ? 'VIS' : 'LIST';
    $('btn-mode').title = on ? 'Show the visualizer (L)' : 'List mode: hide the visualizer (L)';
    persist();
  }
  $('btn-mode').onclick = () => setSimple(!state.simple);

  const vol = $('volume');
  vol.value = Math.round(player.volume * 100);
  setFill(vol);
  vol.oninput = () => { player.volume = vol.value / 100; setFill(vol); persist(); };
  const nudgeVolume = (d) => {
    player.volume += d;
    vol.value = Math.round(player.volume * 100);
    setFill(vol);
    persist();
    toast(`VOL ${vol.value}`);
  };

  const seek = $('seek');
  seek.addEventListener('pointerdown', () => { state.seeking = true; });
  seek.addEventListener('input', () => {
    setFill(seek);
    $('t-cur').textContent = fmt((seek.value / 1000) * player.duration);
  });
  seek.addEventListener('change', () => {
    state.seeking = false;
    const t = (seek.value / 1000) * player.duration;
    if (isGuest()) return sync.command('seek', t);
    player.time = t;
  });

  $('search').addEventListener('input', (e) => { state.filter = e.target.value; renderPlaylist(); });

  $('btn-folder').onclick = async () => {
    try {
      const added = addTracks(await invoke('pick_folder'));
      if (added) toast(`+${added} SONGS`);
      else if (isAndroid) toast(state.tracks.length ? 'NO NEW MUSIC FOUND' : 'NO MUSIC FOUND (ALLOW ACCESS?)');
    } catch (err) { toast(String(err)); }
  };
  if (isAndroid) {
    $('btn-folder').textContent = 'SCAN';
    $('btn-folder').title = 'Find the music on this phone';
    document.querySelector('#empty .small').innerHTML = 'Allow access to music,<br>then tap SCAN';
  }

  // Android: custom folder through the system folder picker (MainActivity.kt answers via __mzikaFolderPicked)
  if (isAndroid && window.MzikaAndroid) {
    document.body.classList.add('can-pick-folder');
    $('btn-add-folder').onclick = () => window.MzikaAndroid.pickFolder();
  }
  window.__mzikaFolderPicked = async (path, error, files) => {
    if (error) return toast(error);
    if (!path) return; // cancelled
    const name = (path.split('/').filter(Boolean).pop() || 'FOLDER').toUpperCase();
    try {
      const res = await invoke('add_folder', { path, files: files || [] });
      const added = addTracks(res.added);
      if (added) toast(`+${added} SONGS FROM ${name}`);
      else if (res.found) toast(`${name}: ALREADY IN YOUR LIST (${res.found} SONGS)`);
      else toast(`NO MUSIC FOUND IN ${name}`);
    } catch (err) { toast(String(err).toUpperCase()); }
  };

  // Android asks for the music permission when the app opens: once the user answers and
  // comes back to the app, scan again if the library is still empty.
  async function scanIfEmpty() {
    if (!isAndroid || state.tracks.length) return;
    try { addTracks(await invoke('scan_device')); } catch { /* permission not granted yet */ }
  }
  window.addEventListener('focus', scanIfEmpty);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scanIfEmpty(); });

  // REFRESH: new songs in the library's folders come in, deleted ones go out
  let refreshing = false;
  async function refreshLibrary() {
    if (refreshing) return;
    refreshing = true;
    $('btn-refresh').textContent = '…';
    try {
      if (isAndroid && !state.tracks.length) addTracks(await invoke('scan_device').catch(() => []));
      const res = await invoke('refresh_library');
      const gone = new Set(res.removed);
      if (gone.size) {
        state.tracks = state.tracks.filter((t) => !gone.has(t.id));
        state.order = state.order.filter((id) => !gone.has(id));
      }
      const added = addTracks(res.added); // also redraws the list
      if (!added && gone.size) renderPlaylist();
      toast(added || gone.size
        ? [added && `+${added} NEW`, gone.size && `${gone.size} GONE`].filter(Boolean).join(' · ')
        : 'NO NEW SONGS');
    } catch (err) {
      toast(String(err).toUpperCase().slice(0, 60));
    } finally {
      refreshing = false;
      $('btn-refresh').textContent = 'REFRESH';
    }
  }
  $('btn-refresh').onclick = refreshLibrary;

  $('btn-clear').onclick = async () => {
    if (!state.tracks.length || !confirm('Remove all folders from the library? (your files are not deleted)')) return;
    await invoke('clear_library');
    player.pause();
    state.tracks = []; state.order = []; state.current = null;
    $('np-title').textContent = 'NO TAPE';
    $('np-artist').textContent = '—';
    mediaPush();
    renderPlaylist();
  };

  // ---------- drag & drop (Rust receives the paths and scans them) ----------
  listen('tauri://drag-enter', () => document.body.classList.add('dragging'));
  listen('tauri://drag-leave', () => document.body.classList.remove('dragging'));
  listen('tauri://drag-drop', () => document.body.classList.remove('dragging'));
  listen('library-added', (e) => {
    const added = addTracks(e.payload);
    toast(added ? `+${added} SONGS` : 'NO NEW MUSIC FOUND');
  });

  // ---------- FX: speed, pitch, EQ, reverb, 8D ----------
  const PRESETS = {
    'NORMAL':         {},
    'NIGHTCORE':      { speed: 1.25, vinyl: true, treble: 3 },
    'SLOWED+REVERB':  { speed: 0.85, vinyl: true, reverb: 45, bass: 3 },
    'CHIPMUNK':       { pitch: 7 },
    'DEEP VOICE':     { pitch: -5, bass: 2 },
    'BASS BOOST':     { bass: 9, mid: -1 },
    '8D AUDIO':       { pan8d: 80, reverb: 20 },
    'LO-FI':          { speed: 0.95, vinyl: true, treble: -8, bass: 2, reverb: 15 },
  };
  const FX_UNITS = {
    speed: (v) => `${v.toFixed(2)}x`,
    pitch: (v) => `${v > 0 ? '+' : ''}${Math.round(v * 10) / 10} st`,
    bass: (v) => `${v > 0 ? '+' : ''}${v} dB`, mid: (v) => `${v > 0 ? '+' : ''}${v} dB`, treble: (v) => `${v > 0 ? '+' : ''}${v} dB`,
    reverb: (v) => `${v}%`, pan8d: (v) => `${v}%`,
  };
  const fxInputs = [...document.querySelectorAll('[data-fx]')];
  for (const input of fxInputs) if (+input.min < 0) input.classList.add('bipolar');

  // Reflect player.fx in the panel (sliders, labels, vinyl box, active preset).
  function renderFx() {
    const fx = player.fx;
    for (const input of fxInputs) {
      const key = input.dataset.fx;
      input.value = fx[key];
      setFill(input);
      $(`out-${key}`).textContent = FX_UNITS[key](key === 'pitch' ? player.effectivePitch : fx[key]);
    }
    $('fx-vinyl').checked = fx.vinyl;
    $('fx-pitch').disabled = fx.vinyl;
    if (fx.vinyl) { // show where the pitch lands, even though the slider is locked
      $('fx-pitch').value = Math.max(-12, Math.min(12, Math.round(player.effectivePitch)));
      setFill($('fx-pitch'));
    }
    const base = window.Player.defaultFx;
    const active = Object.entries(PRESETS).find(([, p]) =>
      Object.keys(base).every((k) => (p[k] ?? base[k]) === fx[k]));
    document.querySelectorAll('#presets .px-btn').forEach((b) => b.classList.toggle('on', !!active && b.textContent === active[0]));
    $('side').classList.toggle('fx-active', Object.keys(base).some((k) => base[k] !== fx[k]));
  }

  function setFx(changes) {
    if (sync && sync.fxCommand(changes)) return renderFx(); // listening along: it changes for the whole room
    player.setFx(changes);
    renderFx();
    persist();
    if (sync) sync.changed(true);
  }

  for (const input of fxInputs) {
    input.addEventListener('input', () => setFx({ [input.dataset.fx]: +input.value }));
    input.addEventListener('dblclick', () => setFx({ [input.dataset.fx]: window.Player.defaultFx[input.dataset.fx] })); // double-click = reset
  }
  $('fx-vinyl').onchange = (e) => setFx({ vinyl: e.target.checked, pitch: 0 });
  $('btn-fx-reset').onclick = () => { setFx({ ...window.Player.defaultFx }); toast('FX RESET'); };
  for (const name of Object.keys(PRESETS)) {
    const b = document.createElement('button');
    b.className = 'px-btn';
    b.textContent = name;
    b.onclick = () => { setFx({ ...window.Player.defaultFx, ...PRESETS[name] }); toast(name); };
    $('presets').append(b);
  }

  // Side tabs
  function showPanel(name) {
    document.querySelectorAll('.side-tab').forEach((t) => t.classList.toggle('active', t.dataset.panel === name));
    $('panel-lib').hidden = name !== 'lib';
    $('panel-fx').hidden = name !== 'fx';
    $('panel-sync').hidden = name !== 'sync';
  }
  document.querySelectorAll('.side-tab').forEach((t) => { t.onclick = () => showPanel(t.dataset.panel); });

  const nudgeFx = (key, delta, min, max) => {
    const v = Math.round((player.fx[key] + delta) * 100) / 100;
    setFx({ [key]: Math.max(min, Math.min(max, v)) });
    toast(`${key.toUpperCase()} ${FX_UNITS[key](key === 'pitch' ? player.effectivePitch : player.fx[key])}`);
  };

  // ---------- keyboard ----------
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' && e.target.type !== 'range') {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    const k = e.key.toLowerCase();
    const actions = {
      ' ': togglePlay, n: () => step(1), p: () => step(-1),
      arrowright: () => { player.time += 5; }, arrowleft: () => { player.time -= 5; },
      arrowup: () => nudgeVolume(0.05), arrowdown: () => nudgeVolume(-0.05),
      v: nextVis, t: nextTheme, f: toggleFull, l: () => setSimple(!state.simple),
      s: () => $('btn-shuffle').click(), r: () => $('btn-repeat').click(),
      '/': () => { showPanel('lib'); $('search').focus(); },
      '[': () => nudgeFx('speed', -0.05, 0.5, 2), ']': () => nudgeFx('speed', 0.05, 0.5, 2),
      '-': () => { if (!player.fx.vinyl) nudgeFx('pitch', -1, -12, 12); },
      '=': () => { if (!player.fx.vinyl) nudgeFx('pitch', 1, -12, 12); },
      '0': () => $('btn-fx-reset').click(),
      x: () => showPanel($('panel-fx').hidden ? 'fx' : 'lib'),
      f5: refreshLibrary,
      delete: () => { if (state.current !== null) removeTrack(state.current); },
    };
    if (actions[k]) { e.preventDefault(); actions[k](); }
  });

  // ---------- render loop ----------
  function frame(ms) {
    const t = ms / 1000;
    if (!state.simple) Visualizers.draw(ctx, state.vis, player.sample(), t, state.theme); // no drawing in list mode
    if (!state.seeking && player.duration) {
      seek.value = Math.round((player.time / player.duration) * 1000);
      setFill(seek);
      $('t-cur').textContent = fmt(player.time);
    }
    requestAnimationFrame(frame);
  }

  // ---------- start ----------
  if (saved.fx) player.setFx({ ...window.Player.defaultFx, ...saved.fx });
  renderFx();
  setShuffle(state.shuffle);
  setRepeat(state.repeat);
  setVis(state.vis);
  setTheme(state.theme);
  setSimple(state.simple);
  renderPlaylist();
  requestAnimationFrame(frame);
  invoke('restore_library')
    .then((list) => { if (list.length) addTracks(list); else return scanIfEmpty(); })
    .catch((err) => toast(String(err)));
})();
