// Audio engine: an <audio> element for playback + the Web Audio API for the visualizers.
// The song bytes come from Rust (track_bytes) and are played from a Blob URL,
// which keeps them same-origin so the analyser can read them.
(() => {
  const MIME = { mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
                 opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac' };

  class Player extends EventTarget {
    constructor(invoke) {
      super();
      this.invoke = invoke;
      this.audio = new Audio();
      this.audio.preload = 'auto';
      this.url = null;
      this.ctx = null;
      this.analyser = null;
      this.freq = null;
      this.wave = null;
      this.bassAvg = 0;
      this.loadToken = 0;
      for (const ev of ['play', 'pause', 'ended', 'timeupdate', 'loadedmetadata', 'error']) {
        this.audio.addEventListener(ev, () => this.dispatchEvent(new Event(ev)));
      }
    }

    // Browsers only allow an AudioContext after a user gesture, so build it lazily.
    ensureGraph() {
      if (this.ctx) return;
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = this.ctx.createMediaElementSource(this.audio);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.78;
      src.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
      this.freq = new Uint8Array(this.analyser.frequencyBinCount);
      this.wave = new Uint8Array(this.analyser.fftSize);
    }

    async load(track) {
      const token = ++this.loadToken; // ignore slow loads that were overtaken by a newer click
      this.ensureGraph();
      const bytes = await this.invoke('track_bytes', { id: track.id });
      if (token !== this.loadToken) return false;
      const blob = new Blob([bytes], { type: MIME[track.ext] || 'audio/mpeg' });
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = URL.createObjectURL(blob);
      this.audio.src = this.url;
      return true;
    }

    async play() {
      this.ensureGraph();
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      return this.audio.play();
    }
    pause() { this.audio.pause(); }
    get paused() { return this.audio.paused; }
    get hasSource() { return !!this.audio.src; }
    get duration() { return Number.isFinite(this.audio.duration) ? this.audio.duration : 0; }
    get time() { return this.audio.currentTime; }
    set time(v) { if (this.duration) this.audio.currentTime = Math.max(0, Math.min(this.duration, v)); }
    get volume() { return this.audio.volume; }
    set volume(v) { this.audio.volume = Math.max(0, Math.min(1, v)); }

    // One frame of analysis for the visualizers (null when nothing is playing).
    sample() {
      if (!this.analyser || this.audio.paused) return null;
      this.analyser.getByteFrequencyData(this.freq);
      this.analyser.getByteTimeDomainData(this.wave);
      const avg = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += this.freq[i]; return s / (b - a) / 255; };
      const bass = avg(1, 12), mid = avg(12, 120), treble = avg(120, 400);
      // A "beat" = bass clearly above its recent average.
      const beat = bass > 0.35 && bass > this.bassAvg * 1.25;
      this.bassAvg = this.bassAvg * 0.92 + bass * 0.08;
      return { freq: this.freq, wave: this.wave, bass, mid, treble, beat };
    }
  }

  window.Player = Player;
})();
