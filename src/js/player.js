// Audio engine: an <audio> element for playback + the Web Audio API for effects and visualizers.
// The song bytes come from Rust (track_bytes) and are played from a Blob URL,
// which keeps them same-origin so Web Audio can process them.
//
// Signal chain:
//   <audio> (speed) → pitch shifter → bass → mid → treble → 8D panner ─┬─ dry ──┬→ analyser → speakers
//                                                                      └─ reverb ┘
(() => {
  const MIME = { mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
                 opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac' };

  const DEFAULT_FX = { speed: 1, pitch: 0, vinyl: false, bass: 0, mid: 0, treble: 0, reverb: 0, pan8d: 0 };

  // A synthetic "room": stereo noise that fades out, used as the reverb's impulse response.
  function makeImpulse(ctx, seconds = 2.6, decay = 3) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const ir = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const data = ir.getChannelData(c);
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return ir;
  }

  class Player extends EventTarget {
    constructor(invoke) {
      super();
      this.invoke = invoke;
      this.audio = new Audio();
      this.audio.preload = 'auto';
      this.url = null;
      this.ctx = null;
      this.graph = null;      // promise: the Web Audio graph is built once
      this.nodes = {};
      this.pitchSupported = false;
      this.fx = { ...DEFAULT_FX };
      this.freq = null;
      this.wave = null;
      this.bassAvg = 0;
      this.loadToken = 0;
      for (const ev of ['play', 'pause', 'ended', 'timeupdate', 'loadedmetadata', 'error', 'seeked', 'ratechange']) {
        this.audio.addEventListener(ev, () => this.dispatchEvent(new Event(ev)));
      }
    }

    // Browsers only allow an AudioContext after a user gesture, so build it lazily.
    ensureGraph() {
      if (!this.graph) this.graph = this.buildGraph();
      return this.graph;
    }

    async buildGraph() {
      const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const n = this.nodes;
      n.source = ctx.createMediaElementSource(this.audio);

      try {
        await ctx.audioWorklet.addModule('js/pitch-worklet.js');
        n.pitch = new AudioWorkletNode(ctx, 'pitch-shifter', { outputChannelCount: [2] });
        this.pitchSupported = true;
      } catch (err) {
        console.warn('Pitch shifter unavailable:', err);
        n.pitch = ctx.createGain(); // pass-through
      }

      const eq = (type, freq) => {
        const f = ctx.createBiquadFilter();
        f.type = type;
        f.frequency.value = freq;
        if (type === 'peaking') f.Q.value = 0.9;
        return f;
      };
      n.bass = eq('lowshelf', 200);
      n.mid = eq('peaking', 1000);
      n.treble = eq('highshelf', 4000);

      // 8D: a slow oscillator moves the sound from ear to ear.
      n.panner = ctx.createStereoPanner();
      n.lfo = ctx.createOscillator();
      n.lfo.frequency.value = 0.12;
      n.lfoDepth = ctx.createGain();
      n.lfoDepth.gain.value = 0;
      n.lfo.connect(n.lfoDepth).connect(n.panner.pan);
      n.lfo.start();

      n.dry = ctx.createGain();
      n.wet = ctx.createGain();
      n.reverb = ctx.createConvolver();
      n.reverb.buffer = makeImpulse(ctx);

      n.analyser = ctx.createAnalyser();
      n.analyser.fftSize = 2048;
      n.analyser.smoothingTimeConstant = 0.78;

      n.source.connect(n.pitch).connect(n.bass).connect(n.mid).connect(n.treble).connect(n.panner);
      n.panner.connect(n.dry).connect(n.analyser);
      n.panner.connect(n.reverb).connect(n.wet).connect(n.analyser);
      n.analyser.connect(ctx.destination);

      this.freq = new Uint8Array(n.analyser.frequencyBinCount);
      this.wave = new Uint8Array(n.analyser.fftSize);
      this.applyFx();
    }

    // ---------- effects ----------
    setFx(changes) {
      Object.assign(this.fx, changes);
      this.applyFx();
    }
    resetFx() { this.setFx(DEFAULT_FX); }
    static get defaultFx() { return { ...DEFAULT_FX }; }

    applyFx() {
      const fx = this.fx, a = this.audio;
      // Speed: the browser time-stretches and keeps the pitch... unless vinyl mode,
      // where pitch follows speed like a turntable.
      a.defaultPlaybackRate = fx.speed; // survives loading the next song
      a.playbackRate = fx.speed;
      a.preservesPitch = !fx.vinyl;
      a.webkitPreservesPitch = !fx.vinyl; // older WebKit (Linux, older macOS)
      const n = this.nodes;
      if (!this.ctx) return;
      const t = this.ctx.currentTime, smooth = (param, v) => param.setTargetAtTime(v, t, 0.03);
      if (this.pitchSupported) n.pitch.parameters.get('ratio').value = fx.vinyl ? 1 : Math.pow(2, fx.pitch / 12);
      smooth(n.bass.gain, fx.bass);
      smooth(n.mid.gain, fx.mid);
      smooth(n.treble.gain, fx.treble);
      // equal-power dry/wet mix so turning reverb up doesn't make it much louder
      const w = fx.reverb / 100;
      smooth(n.dry.gain, Math.cos(w * Math.PI / 2));
      smooth(n.wet.gain, Math.sin(w * Math.PI / 2) * 1.4);
      smooth(n.lfoDepth.gain, fx.pan8d / 100);
    }

    // The pitch you actually hear, in semitones (vinyl mode derives it from speed).
    get effectivePitch() {
      return this.fx.vinyl ? 12 * Math.log2(this.fx.speed) : this.fx.pitch;
    }

    // ---------- playback ----------
    async load(track) {
      const token = ++this.loadToken; // ignore slow loads that were overtaken by a newer click
      await this.ensureGraph();
      const bytes = await this.invoke('track_bytes', { id: track.id });
      if (token !== this.loadToken) return false;
      const blob = new Blob([bytes], { type: MIME[track.ext] || 'audio/mpeg' });
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = URL.createObjectURL(blob);
      this.audio.src = this.url;
      this.applyFx(); // a new source resets playbackRate in some engines
      return true;
    }

    // Synced listening: play a song that came from another device (not in the library).
    async loadBytes(data, ext) {
      const token = ++this.loadToken;
      await this.ensureGraph();
      if (token !== this.loadToken) return false;
      const blob = new Blob([data], { type: MIME[ext] || 'audio/mpeg' });
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = URL.createObjectURL(blob);
      this.audio.src = this.url;
      this.applyFx();
      return true;
    }

    async play() {
      await this.ensureGraph();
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
      const an = this.nodes.analyser;
      if (!an || this.audio.paused) return null;
      an.getByteFrequencyData(this.freq);
      an.getByteTimeDomainData(this.wave);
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
