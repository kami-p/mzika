// Real-time pitch shifter (runs on the audio thread as an AudioWorklet).
//
// How it works: the sound is written into a short ring buffer and read back by two
// "tape heads" whose delay slowly changes. A delay that shrinks = reading faster =
// higher pitch; a delay that grows = lower pitch. When a head reaches the end of
// its window it jumps back, and the two heads cross-fade (sin² windows, half a
// window apart) so the jumps aren't heard. Speed is untouched: only the pitch moves.

const WINDOW = 0.06;   // seconds per grain: shorter = less echo, longer = smoother
const BUFFER = 1 << 15; // ring buffer size in samples (must be a power of two)

class PitchShifter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'ratio', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    this.buffers = [new Float32Array(BUFFER), new Float32Array(BUFFER)];
    this.write = 0;
    this.phase = 0;
    this.win = Math.round(WINDOW * sampleRate);
  }

  read(buf, delay) {
    // linear interpolation between the two nearest samples
    const pos = this.write - delay;
    const i = Math.floor(pos);
    const frac = pos - i;
    const a = buf[i & (BUFFER - 1)], b = buf[(i + 1) & (BUFFER - 1)];
    return a + (b - a) * frac;
  }

  process(inputs, outputs, params) {
    const input = inputs[0], output = outputs[0];
    const ratio = params.ratio[0];
    const frames = output[0].length;
    const bypass = Math.abs(ratio - 1) < 1e-4;
    const step = (1 - ratio) / this.win;
    const win = this.win;

    for (let n = 0; n < frames; n++) {
      // store the incoming sample of each channel (mono input is copied to both)
      for (let c = 0; c < 2; c++) {
        const ch = input[c] || input[0];
        this.buffers[c][this.write & (BUFFER - 1)] = ch ? ch[n] : 0;
      }
      if (bypass) {
        for (let c = 0; c < output.length; c++) output[c][n] = this.buffers[c][this.write & (BUFFER - 1)];
      } else {
        this.phase += step;
        this.phase -= Math.floor(this.phase); // wrap to 0..1
        const p1 = this.phase, p2 = (p1 + 0.5) % 1;
        const g1 = Math.sin(Math.PI * p1) ** 2, g2 = Math.sin(Math.PI * p2) ** 2; // g1 + g2 = 1
        const d1 = 2 + p1 * win, d2 = 2 + p2 * win;
        for (let c = 0; c < output.length; c++) {
          const buf = this.buffers[c];
          output[c][n] = this.read(buf, d1) * g1 + this.read(buf, d2) * g2;
        }
      }
      this.write++;
    }
    return true;
  }
}

registerProcessor('pitch-shifter', PitchShifter);
