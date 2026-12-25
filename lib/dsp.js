// Small DSP toolbox: FFT, zero-phase filters, WAV I/O, loudness.

export const SR = 44100;

export class FFT {
  constructor(n) {
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    const bits = Math.log2(n);
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
  }
  // Magnitudes of a windowed real frame, written to out[0..n/2].
  mags(x, start, win, out) {
    const { n, re, im, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = start + i;
      re[rev[i]] = j >= 0 && j < x.length ? x[j] * win[i] : 0;
    }
    im.fill(0);
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let k = 0, t = 0; k < half; k++, t += step) {
          const a = i + k;
          const b = a + half;
          const tr = re[b] * cos[t] + im[b] * sin[t];
          const ti = im[b] * cos[t] - re[b] * sin[t];
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    for (let i = 0; i <= n / 2; i++) out[i] = Math.hypot(re[i], im[i]);
  }
}

export function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

export function biquad(type, f, q = Math.SQRT1_2, sr = SR) {
  const w = (2 * Math.PI * f) / sr;
  const c = Math.cos(w);
  const a = Math.sin(w) / (2 * q);
  const a0 = 1 + a;
  const b1 = type === 'lp' ? 1 - c : -(1 + c);
  const b0 = Math.abs(b1) / 2;
  return [b0 / a0, b1 / a0, b0 / a0, (-2 * c) / a0, (1 - a) / a0];
}

export function filter(x, [b0, b1, b2, a1, a2], reverse = false) {
  const n = x.length;
  const y = new Float32Array(n);
  let z1 = 0;
  let z2 = 0;
  for (let k = 0; k < n; k++) {
    const i = reverse ? n - 1 - k : k;
    const v = x[i];
    const o = b0 * v + z1;
    z1 = b1 * v - a1 * o + z2;
    z2 = b2 * v - a2 * o;
    y[i] = o;
  }
  return y;
}

export const filtfilt = (x, c) => filter(filter(x, c), c, true);

// Splits into three bands that add back up to exactly the input.
export function splitBands(x, lowHz = 180, highHz = 3000) {
  const low = filtfilt(x, biquad('lp', lowHz));
  const high = filtfilt(x, biquad('hp', highHz));
  const mid = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) mid[i] = x[i] - low[i] - high[i];
  return { low, mid, high };
}

// Integrated loudness, ITU-R BS.1770 style (K-weighting + gating).
export function loudness(L, R) {
  const shelf = [1.5308412300, -2.6509799952, 1.1690790799, -1.6636551133, 0.7125954281];
  const hp = [1, -2, 1, -1.9891696736, 0.9891990358];
  const kl = filter(filter(L, shelf), hp);
  const kr = filter(filter(R, shelf), hp);
  const win = Math.round(0.4 * SR);
  const hop = Math.round(0.1 * SR);
  const p = [];
  for (let s = 0; s + win <= L.length; s += hop) {
    let e = 0;
    for (let i = s; i < s + win; i += 2) e += kl[i] * kl[i] + kr[i] * kr[i];
    p.push((2 * e) / win);
  }
  const db = (v) => -0.691 + 10 * Math.log10(v + 1e-12);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / (a.length || 1);
  const g1 = p.filter((v) => db(v) > -70);
  if (!g1.length) return -70;
  const thr = db(mean(g1)) - 10;
  return db(mean(g1.filter((v) => db(v) > thr)));
}

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : 0;
};
export const quantile = (a, q) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0;
};
