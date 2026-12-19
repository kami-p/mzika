// Pixeltape UI: library, playlist, controls, keyboard shortcuts, render loop.
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const $ = (id) => document.getElementById(id);

  const player = new window.Player(invoke);
  const canvas = $('vis');
  const ctx = canvas.getContext('2d');

  const saved = JSON.parse(localStorage.getItem('pixeltape') || '{}');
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
  };
  player.volume = saved.volume ?? 0.8;

  const persist = () => localStorage.setItem('pixeltape', JSON.stringify({
    shuffle: state.shuffle, repeat: state.repeat, vis: state.vis, theme: state.theme, volume: player.volume,
  }));

  // ---------- helpers ----------
  const fmt = (s) => {
    if (!Number.isFinite(s) || s <= 0) return '0:00';
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  };
  const byId = (id) => state.tracks.find((t) => t.id === id);
  let toastTimer;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }
  const setFill = (input) => input.style.setProperty('--fill', `${(input.value / input.max) * 100}%`);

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
      li.append(mark, info, dur);
      frag.append(li);
    }
    ol.replaceChildren(frag);
    $('count').textContent = q ? `${shown.length}/${state.tracks.length}` : String(state.tracks.length);
    document.body.classList.toggle('has-tracks', state.tracks.length > 0);
  }

  $('playlist').addEventListener('click', (e) => {
    const li = e.target.closest('li');
    if (li) playTrack(Number(li.dataset.id));
  });

  // ---------- playback ----------
  let coverUrl = null;
  async function showCover(track) {
    const box = $('cover');
    box.classList.remove('has-art');
    box.style.backgroundImage = '';
    try {
      const bytes = await invoke('track_cover', { id: track.id });
      if (state.current !== track.id || !bytes || !bytes.byteLength) return;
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
    if (!state.tracks.length) return;
    if (!player.hasSource) return step(1);
    if (player.paused) await player.play().catch((e) => toast(String(e)));
    else player.pause();
  }

  player.addEventListener('play', () => { $('btn-play').textContent = '❚❚'; });
  player.addEventListener('pause', () => { $('btn-play').textContent = '▶'; });
  player.addEventListener('ended', () => {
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

  const toggleFull = () => document.body.classList.toggle('full');
  $('btn-full').onclick = toggleFull;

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
    player.time = (seek.value / 1000) * player.duration;
    state.seeking = false;
  });

  $('search').addEventListener('input', (e) => { state.filter = e.target.value; renderPlaylist(); });

  $('btn-folder').onclick = async () => {
    try {
      const added = addTracks(await invoke('pick_folder'));
      if (added) toast(`+${added} SONGS`);
    } catch (err) { toast(String(err)); }
  };

  $('btn-clear').onclick = async () => {
    if (!state.tracks.length || !confirm('Remove all folders from the library? (your files are not deleted)')) return;
    await invoke('clear_library');
    player.pause();
    state.tracks = []; state.order = []; state.current = null;
    $('np-title').textContent = 'NO TAPE';
    $('np-artist').textContent = '—';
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
      v: nextVis, t: nextTheme, f: toggleFull,
      s: () => $('btn-shuffle').click(), r: () => $('btn-repeat').click(),
      '/': () => $('search').focus(),
    };
    if (actions[k]) { e.preventDefault(); actions[k](); }
  });

  // ---------- render loop ----------
  function frame(ms) {
    const t = ms / 1000;
    Visualizers.draw(ctx, state.vis, player.sample(), t, state.theme);
    if (!state.seeking && player.duration) {
      seek.value = Math.round((player.time / player.duration) * 1000);
      setFill(seek);
      $('t-cur').textContent = fmt(player.time);
    }
    requestAnimationFrame(frame);
  }

  // ---------- start ----------
  setShuffle(state.shuffle);
  setRepeat(state.repeat);
  setVis(state.vis);
  setTheme(state.theme);
  renderPlaylist();
  requestAnimationFrame(frame);
  invoke('restore_library')
    .then((list) => { if (list.length) addTracks(list); })
    .catch((err) => toast(String(err)));
})();
