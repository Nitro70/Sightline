// Plays decoded audio handed over from the page. Packets arrive in bursts, so
// a short buffer smooths them out; if it ever grows long, it skips ahead to
// stay close to real time rather than drifting behind the picture.
class SightlinePlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = sampleRate * 2;
    this.left = new Float32Array(this.cap);
    this.right = new Float32Array(this.cap);
    this.read = 0;
    this.write = 0;
    this.fill = 0;
    this.playing = false;
    this.target = Math.round(sampleRate * 0.05);
    this.max = Math.round(sampleRate * 0.3);
    this.port.onmessage = (e) => this.push(e.data.c);
  }

  push(chans) {
    const l = chans[0], r = chans[1] || chans[0], n = l.length;
    if (n > this.cap) return;
    if (this.fill + n > this.cap) this.skip(this.fill + n - this.cap);
    let w = this.write;
    for (let i = 0; i < n; i++) {
      this.left[w] = l[i];
      this.right[w] = r[i];
      if (++w === this.cap) w = 0;
    }
    this.write = w;
    this.fill += n;
    if (this.fill > this.max) this.skip(this.fill - this.target);
  }

  skip(n) {
    this.read = (this.read + n) % this.cap;
    this.fill -= n;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const n = out[0].length;
    if (!this.playing) {
      if (this.fill < this.target) return true;
      this.playing = true;
    }
    if (this.fill < n) {
      this.playing = false; // ran dry: wait for the buffer to refill
      return true;
    }
    let r = this.read;
    const a = out[0], b = out[1] || out[0];
    for (let i = 0; i < n; i++) {
      a[i] = this.left[r];
      b[i] = this.right[r];
      if (++r === this.cap) r = 0;
    }
    this.read = r;
    this.fill -= n;
    return true;
  }
}

registerProcessor('sightline-player', SightlinePlayer);
