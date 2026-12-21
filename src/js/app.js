// Mzika UI: library, playlist, controls, keyboard shortcuts, render loop.
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const $ = (id) => document.getElementById(id);

  // No browser-style context/inspect menu in the packaged app.
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    const blocked = e.key === 'F12'
      || ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i', 'j', 'c'].includes(k))
      || ((e.ctrlKey || e.metaKey) && k === 'u');
    if (blocked) e.preventDefault();
  }, true);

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
    playlists: new Map(Object.entries(JSON.parse(localStorage.getItem('mzika-playlists') || '{}'))),
    view: 'songs', group: '', sort: saved.sort || 'default', desc: !!saved.desc,
    context: null, queue: [],
  };
  player.volume = saved.volume ?? 0.8;

  const persist = () => localStorage.setItem('mzika', JSON.stringify({
    shuffle: state.shuffle, repeat: state.repeat, vis: state.vis, theme: state.theme, volume: player.volume,
    fx: sync ? sync.ownFx() : player.fx, // not the DJ's FX while listening along
    simple: state.simple, sort: state.sort, desc: state.desc,
  }));

  // ---------- helpers ----------
  const fmt = (s) => {
    if (!Number.isFinite(s) || s <= 0) return '0:00';
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  };
  const byId = (id) => state.tracks.find((t) => t.id === id);
  const keyOf = (t) => String(t.added ?? t.id);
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
    // Upgrade playlists saved by the old index-based player on the first scan.
    if (fresh.length && [...state.playlists.values()].some(ids => ids.some(Number.isInteger))) {
      for (const [name, ids] of state.playlists) {
        state.playlists.set(name, ids.map(id => typeof id === 'string' ? id : byId(id) && keyOf(byId(id))).filter(Boolean));
      }
      savePlaylists();
    }
    rebuildOrder();
    renderPlaylist();
    return fresh.length;
  }

  function rebuildOrder() {
    const available = new Set(state.tracks.map(t => t.id));
    const ids = state.context ? state.context.filter(id => available.has(id)) : [...available];
    if (state.shuffle) {
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      if (ids.includes(state.current)) { // keep the current song first so "next" doesn't repeat it
        ids.splice(ids.indexOf(state.current), 1);
        ids.unshift(state.current);
      }
    }
    state.order = ids;
  }

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const selected = () => state.view.startsWith('list:') ? state.view.slice(5) : '';
  const groupName = t => t[state.view] || `Unknown ${state.view}`;
  let shown = [];

  function visibleTracks() {
    let tracks = state.tracks;
    if (selected()) {
      const index = new Map(tracks.map(t => [keyOf(t), t]));
      tracks = state.playlists.get(selected()).map(key => index.get(key)).filter(Boolean);
    }
    const q = state.filter.trim().toLowerCase();
    const result = tracks.filter(t => (!state.group || groupName(t) === state.group) &&
      (!q || `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(q)));
    const k = state.sort;
    if (k !== 'default') result.sort((a,b) => typeof a[k] === 'number' ? a[k] - b[k] : collator.compare(a[k], b[k]));
    return state.desc ? result.reverse() : result;
  }

  // Only read covers for album cards as they scroll into view.
  const covers = new IntersectionObserver(entries => {
    for (const {target, isIntersecting} of entries) if (isIntersecting) {
      covers.unobserve(target);
      invoke('track_cover', {id: +target.dataset.cover}).then(bytes => {
        if (!bytes?.byteLength || !target.isConnected) return;
        const url = URL.createObjectURL(new Blob([bytes]));
        const img = new Image();
        img.onload = img.onerror = () => URL.revokeObjectURL(url);
        img.src = url;
        img.alt = '';
        target.replaceChildren(img);
      }).catch(() => {});
    }
  });
  function renderPlaylist() {
    const ol = $('playlist');
    covers.disconnect();
    shown = visibleTracks();
    const grouped = !state.group && ['album','artist'].includes(state.view);
    const name = selected();
    $('collection').hidden = !state.group && !name;
    $('collection-name').textContent = name || state.group;
    $('rename').hidden = $('delete').hidden = !name;
    $('play-all').disabled = !shown.length;
    $('count').textContent = String(shown.length);
    $('empty').hidden = !!shown.length;
    $('empty').querySelector('strong').textContent = state.filter ? 'NO MATCHES' : name ? 'EMPTY PLAYLIST' : 'INSERT TAPE';
    $('empty').querySelector('.small').textContent = state.filter ? 'Try another search' : name ? 'Go to SONGS and click ••• to add music' : isAndroid ? 'Allow music access, then tap SCAN' : 'Drop a music folder here or click + FOLDER';
    ol.classList.toggle('albums', grouped && state.view === 'album' && !!shown.length);
    const frag = document.createDocumentFragment();
    if (grouped) {
      const groups = new Map();
      for (const t of shown) {
        const label = groupName(t);
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(t);
      }
      for (const [label, songs] of [...groups].sort(([a],[b]) => collator.compare(a,b) * (state.desc ? -1 : 1))) {
        const li = document.createElement('li');
        li.className = 'group';
        const b = document.createElement('button');
        b.className = 't'; b.title = label;
        if (state.view === 'album') {
          const art = document.createElement('span');
          art.className = 'art'; art.textContent = label[0]; art.dataset.cover = songs[0].id;
          b.append(art); covers.observe(art);
        }
        const count = document.createElement('small');
        count.textContent = `${songs.length} song${songs.length === 1 ? '' : 's'}`;
        b.append(label, count);
        b.onclick = () => { state.group = label; renderPlaylist(); ol.scrollTop = 0; };
        li.append(b); frag.append(li);
      }
    } else for (const [i, t] of shown.entries()) {
      const li = document.createElement('li');
      li.dataset.id = t.id;
      if (t.id === state.current) li.className = 'current';
      const mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = t.id === state.current ? '♪' : i + 1;
      const info = document.createElement('button');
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
      const more = document.createElement('button');
      more.className = 'more'; more.textContent = '•••'; more.title = `Song actions: ${t.title}`;
      more.setAttribute('aria-label', more.title);
      li.append(mark, info, dur, more);
      frag.append(li);
    }
    ol.replaceChildren(frag);
  }

  function savePlaylists() {
    localStorage.setItem('mzika-playlists', JSON.stringify(Object.fromEntries(state.playlists)));
    $('playlist-options').replaceChildren(...Array.from(state.playlists.keys(), name => new Option(name, 'list:' + name)));
    $('playlist-select').value = state.view;
  }
  function browse(view) {
    state.view = $('playlist-select').value = view;
    state.group = state.filter = $('search').value = '';
    renderPlaylist();
    $('playlist').scrollTop = 0;
  }
  function editList(old = '', track = null) {
    const input = $('new-playlist-name');
    input.value = old;
    $('editor-title').textContent = old ? 'Rename playlist' : 'Create playlist';
    $('editor').showModal(); input.select();
    $('editor').querySelector('form').onsubmit = e => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name || (name !== old && state.playlists.has(name))) {
        input.setCustomValidity(name ? 'That playlist already exists' : 'Enter a name');
        input.reportValidity(); input.setCustomValidity(''); return;
      }
      const ids = old ? state.playlists.get(old) : track ? [keyOf(track)] : [];
      if (old) state.playlists.delete(old);
      state.playlists.set(name, ids);
      savePlaylists(); $('editor').close();
      if (track) toast(`Added to ${name}`); else browse('list:' + name);
    };
  }
  $('cancel').onclick = () => $('editor').close();
  $('btn-create-playlist').onclick = () => editList();
  $('rename').onclick = () => editList(selected());
  $('delete').onclick = () => {
    if (!confirm(`Delete playlist “${selected()}”? Your songs stay in the library.`)) return;
    state.playlists.delete(selected()); savePlaylists(); browse('songs');
  };
  $('playlist-select').onchange = e => browse(e.target.value);
  $('back').onclick = () => browse(selected() ? 'songs' : state.view);
  $('sort').value = state.sort;
  $('sort').onchange = e => { state.sort = e.target.value; renderPlaylist(); persist(); };
  function direction() {
    $('direction').textContent = state.desc ? '↓' : '↑';
    $('direction').title = state.desc ? 'Sort ascending' : 'Sort descending';
    $('direction').setAttribute('aria-label', $('direction').title);
  }
  $('direction').onclick = () => { state.desc = !state.desc; direction(); renderPlaylist(); persist(); };
  direction(); savePlaylists();

  function songActions(t) {
    if (!t) return;
    const dialog = $('actions'), add = $('add-to');
    $('song-title').textContent = t.title;
    add.replaceChildren(new Option('Add to playlist…',''), new Option('+ New playlist','new'),
      ...Array.from(state.playlists.keys(), n => new Option(n,'list:' + n)));
    add.onchange = () => {
      if (!add.value) return;
      dialog.close();
      if (add.value === 'new') return editList('', t);
      const name = add.value.slice(5), ids = state.playlists.get(name);
      if (ids.includes(keyOf(t))) return toast('Already in playlist');
      ids.push(keyOf(t)); savePlaylists(); renderPlaylist(); toast(`Added to ${name}`);
    };
    $('remove-song').textContent = selected() ? 'Remove from playlist' : 'Remove from library';
    $('remove-song').onclick = () => {
      dialog.close();
      if (!selected()) return removeTrack(t.id);
      state.playlists.set(selected(), state.playlists.get(selected()).filter(k => k !== keyOf(t)));
      savePlaylists(); renderPlaylist();
    };
    $('queue-next').onclick = () => { dialog.close(); enqueue(t, 'next'); };
    $('queue-add').onclick = () => { dialog.close(); enqueue(t, 'append'); };
    $('close-actions').onclick = () => dialog.close();
    dialog.showModal();
  }

  // ---------- remove a single song (from the list only, the file stays on disk) ----------
  function pruneQueue(gone) {
    const keep = t => t.source || t.bytes || !gone.has(t.id);
    state.queue = state.queue.filter(keep);
    if (sync.isDj()) roomQueue = roomQueue.filter(keep);
    for (let i = history.length - 1; i >= 0; i--) if (!keep(history[i])) history.splice(i, 1);
    renderQueue();
  }
  function removeTrack(id) {
    const track = byId(id);
    if (!track) return;
    if (id === state.current) {
      if (!player.paused && state.order.length > 1) step(1);
      else resetDeck();
    }
    state.tracks = state.tracks.filter((t) => t.id !== id);
    state.order = state.order.filter((x) => x !== id);
    pruneQueue(new Set([id]));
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
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    if (e.target.closest('.more')) songActions(byId(+li.dataset.id));
    else playSelection(+li.dataset.id);
  });
  // desktop: right-click a song
  list.addEventListener('contextmenu', (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    e.preventDefault();
    if (pressedId === Number(li.dataset.id)) return; // the long-press already handled it
    songActions(byId(+li.dataset.id));
  });
  // phone: long-press a song
  list.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li || e.pointerType === 'mouse' || e.target.closest('.more')) return;
    clearTimeout(pressTimer);
    pressedId = null;
    pressTimer = setTimeout(() => {
      pressedId = Number(li.dataset.id);
      suppressClick = true;
      navigator.vibrate?.(30);
      songActions(byId(pressedId));
      setTimeout(() => { pressedId = null; suppressClick = false; }, 600);
    }, 550);
  });
  const cancelPress = () => clearTimeout(pressTimer);
  list.addEventListener('pointerup', cancelPress);
  list.addEventListener('pointercancel', cancelPress);
  list.addEventListener('pointermove', (e) => { if (Math.abs(e.movementX) + Math.abs(e.movementY) > 6) cancelPress(); });
  list.addEventListener('scroll', cancelPress);

  // ---------- playback ----------
  let roomQueue = [], remote = null, loadId = 0, cursor = null;
  const history = [];
  const currentTrack = () => remote || byId(state.current);
  const activeQueue = () => sync?.inRoom() ? roomQueue : state.queue;
  function resetDeck() {
    loadId++; player.loadToken++;
    state.current = cursor = remote = null;
    player.pause(); player.audio.removeAttribute('src'); player.audio.load();
    $('np-title').textContent = 'NO TAPE';
    $('np-artist').textContent = '—';
    $('cover').classList.remove('has-art'); $('cover').style.backgroundImage = '';
    $('t-cur').textContent = $('t-dur').textContent = '0:00';
    $('seek').value = 0; setFill($('seek'));
    updatePlay(); mediaPush(); sync.changed();
  }
  function renderQueue() {
    const items = activeQueue();
    const canEdit = !sync?.inRoom() || sync.isDj();
    $('queue-title').textContent = `${sync?.inRoom() ? 'SHARED QUEUE' : 'UP NEXT'} · ${items.length}`;
    $('btn-queue-clear').hidden = !items.length || !canEdit;
    $('queue').replaceChildren(...items.map((t, i) => {
      const li = document.createElement('li');
      const idx = document.createElement('span');
      idx.className = 'q-idx';
      idx.textContent = `${i + 1}.`;
      const txt = document.createElement('span');
      txt.className = 'q-txt';
      txt.textContent = [t.title, t.artist].filter(Boolean).join(' — ');
      li.append(idx, txt);
      if (canEdit) {
        const del = document.createElement('button');
        del.className = 'q-del';
        del.textContent = '✕';
        del.title = 'Remove from queue';
        del.setAttribute('aria-label', 'Remove from queue');
        del.onclick = () => { items.splice(i, 1); renderQueue(); };
        li.append(del);
      }
      return li;
    }));
    if (!items.length) $('queue').textContent = 'Click ••• on a song to play it next or add it here.';
    if (sync?.isDj()) sync.publishQueue(items);
  }
  $('btn-queue-clear').onclick = () => {
    const items = activeQueue();
    if (!items.length || (sync?.inRoom() && !sync.isDj())) return;
    items.length = 0;
    renderQueue();
    toast('QUEUE CLEARED');
  };
  function enqueue(t, mode) {
    if (sync.inRoom() && !sync.isDj()) {
      if (sync.submit(t, mode)) toast('Sent to shared queue');
      return;
    }
    if (mode === 'play') return playTrack(t);
    const items = activeQueue();
    if (items.length >= 100 && sync.inRoom()) return toast('Shared queue full');
    if (mode === 'next') items.unshift(t); else items.push(t);
    renderQueue(); toast(mode === 'next' ? 'Playing next' : 'Added to queue');
  }
  function playSelection(id) {
    if (!shown.length) return;
    if (sync.inRoom() && !sync.isDj()) {
      if (id != null) return sync.submit(byId(id), 'play');
      if (sync.submit(shown[0], 'play')) for (const t of shown.slice(1,101)) sync.submit(t, 'append');
      return;
    }
    state.context = state.view === 'songs' && !state.filter && state.sort === 'default' && !state.desc
      ? null : shown.map(t => t.id);
    history.length = 0;
    rebuildOrder();
    playTrack(byId(id ?? state.order[0]), true);
  }
  $('play-all').onclick = () => playSelection();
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

  async function playTrack(track, inOrder = false) {
    if (!track) return;
    const token = ++loadId;
    sync.cancelTransfer();
    if (track.source) {
      toast(`Loading ${track.title}…`);
      try { track = await sync.fetchTrack(track); }
      catch (err) {
        if (token === loadId) { toast(err.message); if (activeQueue().length) step(1, true); }
        return;
      }
      if (token !== loadId) return;
    }
    if (inOrder) cursor = track.id;
    remote = track.bytes ? track : null;
    state.current = remote ? null : track.id;
    $('cover').style.backgroundImage = '';
    $('cover').classList.remove('has-art');
    $('np-title').textContent = track.title;
    $('np-artist').textContent = [track.artist, track.album].filter(Boolean).join(' · ') || '—';
    $('t-dur').textContent = fmt(track.duration);
    renderPlaylist();
    document.querySelector('#playlist li.current')?.scrollIntoView({ block: 'nearest' });
    try {
      const loaded = await (remote ? player.loadBytes(track.bytes, track.ext) : player.load(track));
      if (!loaded || token !== loadId) return;
      await player.play();
      if (token !== loadId) return;
      updateMediaSession(track);
      if (!remote) showCover(track);
    } catch (err) {
      toast(`CAN'T PLAY: ${String(err).slice(0, 60)}`);
    }
  }

  function step(dir, auto = false) {
    if (isGuest()) return auto ? undefined : sync.command(dir > 0 ? 'next' : 'prev');
    // "previous" restarts the song if we're more than 3 seconds in, like real players
    if (dir < 0 && player.time > 3) { player.time = 0; return; }
    const items = activeQueue();
    if (dir < 0 && history.length) {
      const last = history.pop();
      if (currentTrack()) items.unshift(currentTrack());
      renderQueue(); return playTrack(last);
    }
    if (dir > 0 && items.length) {
      const next = items.shift();
      if (currentTrack()) history.push(currentTrack());
      if (history.length > 5) history.shift();
      renderQueue(); return playTrack(next);
    }
    if (!state.order.length) return;
    history.length = 0;
    let i = cursor === null ? 0 : state.order.indexOf(cursor) + dir;
    if (i >= state.order.length || i < 0) {
      if (auto && state.repeat === 'off') { player.pause(); player.time = 0; return; }
      i = (i + state.order.length) % state.order.length;
    }
    playTrack(byId(state.order[i]), true);
  }

  async function togglePlay() {
    if (isGuest()) return sync.command('toggle');
    if (!player.hasSource || !currentTrack()) {
      if (activeQueue().length) return step(1);
      return playSelection();
    }
    if (player.paused) await player.play().catch((e) => toast(String(e)));
    else player.pause();
  }

  function updatePlay() {
    $('btn-play').textContent = player.paused ? '▶' : '❚❚';
    $('btn-play').setAttribute('aria-label', player.paused ? 'Play' : 'Pause');
    document.body.classList.toggle('idle', player.paused);
  }
  for (const ev of ['play','pause','ended']) player.addEventListener(ev, updatePlay);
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
    const t = isGuest() ? djSong : currentTrack();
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
  const member = $('sync-member-select');
  const checks = [...$('permissions').querySelectorAll('input')];
  let roles = {}, roomActive = false;
  function showPermissions() {
    const rights = roles[member.value] || {};
    $('permissions').hidden = !member.value;
    for (const box of checks) {
      box.disabled = !!rights.co && box.value !== 'co';
      box.checked = box.disabled || !!rights[box.value];
    }
  }
  member.onchange = showPermissions;
  $('permissions').onchange = e => sync.setRole(member.value, e.target.value, e.target.checked);
  sync = window.createSync({
    player, invoke, toast,
    currentTrack, getTrack: byId, onSubmit: enqueue,
    onQueue: items => { roomQueue = items; renderQueue(); },
    onMembers: (peers, permissions) => {
      roles = permissions;
      const previous = member.value;
      member.replaceChildren(new Option('Select a member…',''), ...peers.map(id => new Option(id + (roles[id]?.co ? ' · Co-admin' : ''), id)));
      member.value = peers.includes(previous) ? previous : peers[0] || '';
      showPermissions();
      if (sync.isDj()) {
        roomQueue = roomQueue.filter(t => !t.source || (peers.includes(t.source) && (roles[t.source]?.co || roles[t.source]?.add)));
        renderQueue();
      }
      const can = sync.can;
      $('btn-play').disabled = $('seek').disabled = !can('playback');
      $('btn-prev').disabled = $('btn-next').disabled = !can('skip');
      $('queue-next').disabled = $('queue-add').disabled = !can('add');
      $('panel-fx').inert = !can('fx');
    },
    onFxChanged: () => renderFx(),
    onNeedServer: () => { showPanel('sync'); $('sync-server-box').open = true; $('sync-server').focus(); },
    // someone else is the DJ: stop our own music, show theirs
    onFollowStart: () => {
      loadId++; player.loadToken++;
      remote = null;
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
      resetDeck();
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
      if (roomActive !== st.inRoom) {
        roomActive = st.inRoom;
        if (!roomActive && remote) resetDeck();
        roomQueue = []; history.length = 0;
        renderQueue();
      }
      $('side').classList.toggle('sync-active', st.inRoom);
      if (!st.inRoom) $('btn-save').hidden = true;
      $('sync-off').hidden = st.inRoom;
      $('sync-on').hidden = !st.inRoom;
      if (!st.inRoom) return;
      $('sync-code-big').textContent = st.code;
      $('sync-role').textContent = !st.connected ? 'ROOM' : st.isDj ? 'HOST' : roles[st.me]?.co ? 'CO-ADMIN' : 'LISTENER';
      const others = Math.max(0, st.members - 1);
      $('sync-info').textContent = !st.connected ? 'CONNECTING…'
        : !others ? 'SEND THIS CODE TO A FRIEND. THEY TYPE IT IN SYNC → JOIN.'
        : st.isDj ? `${others} listening with you. Choose a member to set permissions.`
        : `Your ID: ${st.me} · ${['add','playback','skip','fx'].filter(k => sync.can(k)).join(', ') || 'Listen only'}`;
      $('btn-sync-save').hidden = $('btn-save').hidden = !st.canSave;
      $('members').hidden = !st.isDj || !others;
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
    $('btn-repeat').title = `Repeat: ${mode} (R)`;
    $('btn-repeat').classList.toggle('one', mode === 'one');
    $('btn-repeat').classList.toggle('on', mode !== 'off');
    persist();
  }
  $('btn-repeat').onclick = () => setRepeat({ off: 'all', all: 'one', one: 'off' }[state.repeat]);

  function setVis(name) {
    state.vis = name;
    $('btn-vis').value = name;
    persist();
  }
  const nextVis = () => {
    const n = Visualizers.names;
    setVis(n[(n.indexOf(state.vis) + 1) % n.length]);
  };
  const labels = { BARS: 'BARS', ORBIT: 'RADIAL', SCOPE: 'SCOPE', NEBULA: 'PARTICLES', TUNNEL: 'TUNNEL', MILKDROP: 'MILKDROP', CITY: 'CITY', PULSE: 'PULSE', WAVE: 'WAVE', MATRIX: 'MATRIX' };
  for (const name of Visualizers.names) $('btn-vis').add(new Option(labels[name] || name, name));
  $('btn-vis').onchange = e => setVis(e.target.value);

  const themeLabels = { darkmood: 'DARK MOOD' };
  const themeLabel = (name) => themeLabels[name] || name.toUpperCase();
  function setTheme(name) {
    const p = Visualizers.palettes;
    name = p.includes(name) ? name : p[0];
    state.theme = name;
    document.body.className = document.body.className.replace(/theme-\w+/, `theme-${name}`);
    document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.body).getPropertyValue('--bg').trim() || '#0b0b1a';
    $('btn-theme').title = `Theme: ${themeLabel(name)} — cycle themes (T)`;
    persist();
  }
  const nextTheme = () => {
    const p = Visualizers.palettes;
    setTheme(p[(p.indexOf(state.theme) + 1) % p.length]);
    toast(`THEME: ${themeLabel(state.theme)}`);
  };
  $('btn-theme').onclick = nextTheme;

  // Floating always-on-top mini-player (desktop window shrinks to a compact Spotify-style bar).
  let mini = false, miniPinned = true;
  async function setMini(on) {
    if (isAndroid || on === mini) return;
    if (on && document.body.classList.contains('full')) {
      setFull(false);
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    }
    mini = on;
    document.body.classList.toggle('mini', on);
    $('btn-pip').classList.toggle('on', on);
    $('btn-deck-mini').classList.toggle('on', on);
    if (!on) document.body.classList.remove('mini-float');
    const resized = await invoke('set_mini_mode', { on, pinned: miniPinned }).catch(() => false);
    if (on && mini && resized !== true) document.body.classList.add('mini-float');
  }
  $('btn-pip').onclick = () => setMini(!mini);
  $('btn-deck-mini').onclick = () => setMini(!mini);
  $('btn-expand').onclick = () => setMini(false);
  $('btn-pin').onclick = async () => {
    miniPinned = !miniPinned;
    $('btn-pin').classList.toggle('on', miniPinned);
    $('btn-pin').setAttribute('aria-pressed', miniPinned);
    await invoke('set_always_on_top', { on: miniPinned }).catch(() => {});
    toast(miniPinned ? 'PINNED ON TOP' : 'UNPINNED');
  };
  $('deck').addEventListener('mousedown', (e) => {
    if (!mini || e.button !== 0 || e.target.closest('button, input, select, label, a')) return;
    invoke('start_drag').catch(() => {});
  });
  $('mini-bar').addEventListener('dblclick', (e) => {
    if (!e.target.closest('button')) setMini(false);
  });

  // Frameless window controls (the native title bar/menu is disabled).
  const winMax = $('btn-win-max');
  const minimize = () => invoke('minimize_window').catch(() => {});
  const close = () => invoke('close_window').catch(() => {});
  $('btn-win-min').onclick = $('btn-mini-min').onclick = minimize;
  $('btn-win-close').onclick = $('btn-mini-close').onclick = close;
  winMax.onclick = async () => {
    const maximized = await invoke('toggle_maximize_window').catch(() => null);
    if (maximized === null) return;
    winMax.textContent = maximized ? '❐' : '□';
    winMax.title = maximized ? 'Restore' : 'Maximize';
    winMax.setAttribute('aria-label', winMax.title);
  };
  $('topbar').addEventListener('dblclick', (e) => {
    if (!e.target.closest('button, input, select')) winMax.click();
  });
  // Hold anywhere on the custom top bar to move the frameless window.
  $('topbar').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, input, select, label, a')) return;
    invoke('start_drag').catch(() => {});
  });

  function setFull(on) {
    document.body.classList.toggle('full', on);
    $('btn-full').setAttribute('aria-pressed', on);
    $('btn-full').title = on ? 'Exit fullscreen (Esc)' : 'Fullscreen visualizer (F)';
  }
  async function toggleFull() {
    if (mini) await setMini(false);
    const on = !document.body.classList.contains('full');
    if (on && state.simple) setSimple(false);
    setFull(on);
    if (on) document.documentElement.requestFullscreen?.().catch(() => {});
    else if (document.fullscreenElement) document.exitFullscreen();
  }
  document.addEventListener('fullscreenchange', () => setFull(!!document.fullscreenElement));
  $('btn-full').onclick = toggleFull;

  // List mode: just the player, the music list and FX (handy on phones, saves battery too).
  function setSimple(on) {
    state.simple = on;
    document.body.classList.toggle('simple', on);
    if (on && document.body.classList.contains('full')) toggleFull();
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
  seek.addEventListener('lostpointercapture', () => { state.seeking = false; });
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
        pruneQueue(gone);
        if (gone.has(state.current)) resetDeck();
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
    pruneQueue(new Set(state.tracks.map(t => t.id)));
    state.tracks = []; state.order = []; state.context = null;
    if (!isGuest() && !remote) resetDeck();
    browse('songs');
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
    'VOCAL':          { bass: -3, mid: 5, treble: 2 },
    'CLUB':           { bass: 7, mid: -2, treble: 4, reverb: 15 },
    'ACOUSTIC':       { bass: 2, mid: 2, treble: 3, reverb: 10 },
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
    $('preset-select').value = active?.[0] || '';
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
  const extraPresets = { 'DREAM POP':{reverb:45,treble:3,mid:-1}, 'NIGHT DRIVE':{bass:4,mid:-2,reverb:20}, 'RADIO':{bass:-3,mid:5,treble:-2}, 'UNDERWATER':{bass:5,treble:-6,reverb:65,speed:0.9}, 'BRIGHT':{bass:-1,treble:6,speed:1.05}, 'HAUNTED':{pitch:-3,reverb:75,mid:-2} };
  Object.assign(PRESETS, extraPresets);
  for (const name of Object.keys(PRESETS)) {
    $('preset-select').add(new Option(name, name));
  }

  $('preset-select').onchange = (e) => { if (PRESETS[e.target.value]) { setFx({ ...window.Player.defaultFx, ...PRESETS[e.target.value] }); toast(e.target.value); } };

  // Side tabs
  function showPanel(name) {
    document.querySelectorAll('.side-tab').forEach((t) => t.classList.toggle('active', t.dataset.panel === name));
    $('panel-lib').hidden = name !== 'lib';
    $('panel-queue').hidden = name !== 'queue';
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
    if (document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape' && document.body.classList.contains('full')) return toggleFull();
    if (e.key === 'Escape' && mini) return setMini(false);
    if (e.target.tagName === 'SELECT') return;
    if (e.target.tagName === 'INPUT' && e.target.type !== 'range') {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    const k = e.key.toLowerCase();
    const actions = {
      ' ': togglePlay, n: () => step(1), p: () => step(-1),
      arrowright: () => isGuest() ? sync.command('seek', player.time + 5) : player.time += 5,
      arrowleft: () => isGuest() ? sync.command('seek', player.time - 5) : player.time -= 5,
      arrowup: () => nudgeVolume(0.05), arrowdown: () => nudgeVolume(-0.05),
      v: nextVis, t: nextTheme, f: toggleFull, m: () => setMini(!mini), l: () => setSimple(!state.simple),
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

  // The visualizer grid follows the real screen size, so effects fill any window.
  function fitVisualizer() { Visualizers.resize(canvas); }
  if (window.ResizeObserver) new ResizeObserver(fitVisualizer).observe($('screen'));
  window.addEventListener('resize', fitVisualizer);

  // ---------- render loop ----------
  let lastFrame = -100;
  function frame(ms) {
    requestAnimationFrame(frame);
    if (document.hidden || ms - lastFrame < (player.paused ? 65 : 32)) return;
    lastFrame = ms;
    const t = ms / 1000;
    if (!state.simple && !mini) Visualizers.draw(ctx, state.vis, player.sample(), t, state.theme); // no drawing in list/mini mode
    if (!state.seeking && player.duration) {
      seek.value = Math.round((player.time / player.duration) * 1000);
      setFill(seek);
      $('t-cur').textContent = fmt(player.time);
    }
  }

  // ---------- start ----------
  if (saved.fx) player.setFx({ ...window.Player.defaultFx, ...saved.fx });
  renderFx();
  setShuffle(state.shuffle);
  setRepeat(state.repeat);
  setVis(state.vis);
  setTheme(state.theme);
  setSimple(state.simple);
  updatePlay(); renderQueue();
  renderPlaylist();
  fitVisualizer();
  requestAnimationFrame(frame);
  invoke('restore_library')
    .then((list) => { if (list.length) addTracks(list); else return scanIfEmpty(); })
    .catch((err) => toast(String(err)));
})();
