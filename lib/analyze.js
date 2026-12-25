// Song analysis: tempo, beat grid, downbeats, key, loudness, per-bar features.
import { FFT, SR, biquad, clamp, filter, hann, loudness, median, quantile } from './dsp.js';

export const ANALYSIS_VERSION = 5;
const HOP = 441; // 10 ms
const WIN = 2048;
const FPS = SR / HOP;
// The onset curve peaks once a hit is well inside the analysis window.
// Measured with synthetic clicks in test/run.mjs.
const ONSET_OFFSET = 0.0264;

export function onsetFeatures(mono) {
  const fft = new FFT(WIN);
  const win = hann(WIN);
  const mags = new Float64Array(WIN / 2 + 1);
  const NB = 36;
  const edges = [];
  for (let b = 0; b <= NB; b++) edges.push((30 * Math.pow(14000 / 30, b / NB) * WIN) / SR);
  const lo = [];
  const hi = [];
  for (let b = 0; b < NB; b++) {
    lo.push(Math.max(1, Math.floor(edges[b])));
    hi.push(Math.max(lo[b] + 1, Math.ceil(edges[b + 1])));
  }
  const centre = lo.map((l, b) => (((l + hi[b]) / 2) * SR) / WIN);
  let ms = 0;
  for (let i = 0; i < mono.length; i += 7) ms += mono[i] * mono[i];
  const scale = 1 / (Math.sqrt((ms * 7) / mono.length) + 1e-6);

  const n = Math.max(1, Math.floor((mono.length - WIN) / HOP) + 1);
  const bands = new Float32Array(n * NB);
  const all = new Float32Array(n);
  const low = new Float32Array(n);
  const snare = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    fft.mags(mono, f * HOP, win, mags);
    for (let b = 0; b < NB; b++) {
      let s = 0;
      for (let k = lo[b]; k < hi[b]; k++) s += mags[k];
      const v = Math.log1p((s / (hi[b] - lo[b])) * scale * 0.5);
      bands[f * NB + b] = v;
      if (f >= 2) {
        const d = v - bands[(f - 2) * NB + b];
        if (d > 0) {
          all[f] += d;
          if (centre[b] < 160) low[f] += d;
          else if (centre[b] > 1200 && centre[b] < 9000) snare[f] += d;
        }
      }
    }
  }
  // Drums make sound change constantly; pads and ambience barely do.
  const busy = all.reduce((s, v) => s + v, 0) / n;
  return { n, NB, bands, busy, all: normalise(all), low: normalise(low), snare: normalise(snare) };
}

function normalise(x) {
  const n = x.length;
  const r = 40;
  const out = new Float32Array(n);
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < Math.min(r, n); i++) (sum += x[i]), cnt++;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    if (i + r < n) (sum += x[i + r]), cnt++;
    if (i - r - 1 >= 0) (sum -= x[i - r - 1]), cnt--;
    out[i] = Math.max(0, x[i] - sum / cnt);
    sq += out[i] * out[i];
  }
  const sd = Math.sqrt(sq / n) + 1e-9;
  for (let i = 0; i < n; i++) out[i] = Math.min(6, out[i] / sd);
  return out;
}

function estimateTempo(o) {
  const maxLag = Math.ceil(FPS * 4.2);
  const ac = new Float64Array(maxLag + 2);
  for (let l = 0; l <= maxLag + 1; l++) {
    let s = 0;
    for (let i = l; i < o.length; i++) s += o[i] * o[i - l];
    ac[l] = s / Math.max(1, o.length - l);
  }
  const mean = ac.slice(20).reduce((s, v) => s + v, 0) / (ac.length - 20);
  const at = (l) => {
    const i = Math.floor(l);
    if (i > maxLag) return 0;
    return ac[i] + (ac[i + 1] - ac[i]) * (l - i) - mean;
  };
  let best = 120;
  let bs = -Infinity;
  for (let bpm = 60; bpm <= 200; bpm += 0.25) {
    const l = (60 * FPS) / bpm;
    const s = at(l) + 0.6 * at(2 * l) + 0.2 * at(3 * l) + 0.5 * at(4 * l);
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 118) / 0.75, 2));
    const v = s * prior;
    if (v > bs) (bs = v), (best = bpm);
  }
  return best;
}

function trackBeats(o, bpm) {
  const p = (60 * FPS) / bpm;
  const n = o.length;
  // light smoothing so near-misses still count
  const s = new Float32Array(n);
  for (let i = 0; i < n; i++)
    s[i] = 0.5 * o[i] + 0.25 * ((o[i - 1] || 0) + (o[i + 1] || 0)) + 0.1 * ((o[i - 2] || 0) + (o[i + 2] || 0));
  const score = new Float64Array(n);
  const prev = new Int32Array(n).fill(-1);
  const a = Math.round(p * 0.5);
  const b = Math.round(p * 2);
  const pen = [];
  for (let d = a; d <= b; d++) pen[d] = 100 * Math.log(d / p) ** 2;
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let d = a; d <= b && d <= i; d++) {
      const v = score[i - d] - pen[d];
      if (v > m) (m = v), (prev[i] = i - d);
    }
    score[i] = s[i] + m;
  }
  let i = n - 1;
  for (let k = Math.max(0, n - Math.round(p * 1.5)); k < n; k++) if (score[k] > score[i]) i = k;
  const beats = [];
  while (i >= 0) {
    // sub-frame peak position
    let j = i;
    for (let d = -2; d <= 2; d++) if ((o[i + d] || 0) > (o[j] || 0)) j = i + d;
    const y0 = o[j - 1] || 0;
    const y1 = o[j] || 0;
    const y2 = o[j + 1] || 0;
    const den = y0 - 2 * y1 + y2;
    const off = den < 0 ? clamp((0.5 * (y0 - y2)) / den, -0.5, 0.5) : 0;
    beats.push({ t: (j + off) / FPS + ONSET_OFFSET, w: y1 });
    i = prev[i];
  }
  return beats.reverse();
}

// Most produced music has one constant tempo; fit that when it holds.
function fitGrid(beats, bpm, dur) {
  if (beats.length < 16) return null;
  const strong = quantile(beats.map((b) => b.w), 0.25);
  let p = median(beats.slice(1).map((b, i) => b.t - beats[i].t)) || 60 / bpm;
  const k = [0];
  for (let i = 1; i < beats.length; i++) k.push(k[i - 1] + Math.max(1, Math.round((beats[i].t - beats[i - 1].t) / p)));
  const M = beats.length >> 1;
  const slopes = [];
  for (let i = 0; i + M < beats.length; i++) slopes.push((beats[i + M].t - beats[i].t) / (k[i + M] - k[i]));
  p = median(slopes);
  let t0 = median(beats.map((b, i) => b.t - p * k[i]));
  let tol = 0.05;
  let inl = 0;
  for (let it = 0; it < 6; it++) {
    let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    inl = 0;
    for (let i = 0; i < beats.length; i++) {
      const r = beats[i].t - (t0 + p * k[i]);
      if (Math.abs(r) > tol) continue;
      inl++;
      const w = beats[i].w > strong ? 1 : 0.15;
      sw += w;
      sx += w * k[i];
      sy += w * beats[i].t;
      sxx += w * k[i] * k[i];
      sxy += w * k[i] * beats[i].t;
    }
    const den = sw * sxx - sx * sx;
    if (den <= 0) return null;
    p = (sw * sxy - sx * sy) / den;
    t0 = (sy - p * sx) / sw;
    tol = Math.max(0.025, tol * 0.8);
  }
  const strength = inl / beats.length;
  if (strength < 0.7) return null;
  const first = t0 - Math.floor(t0 / p) * p;
  const out = [];
  for (let t = first; t < dur; t += p) out.push(t);
  return { beats: out, period: p, strength };
}

// Constant-tempo search over the whole song. Music with a fixed tempo has sharp
// lines in the spectrum of its onset curve at the beat, 8th and 16th-note rates,
// which stay clear even when syncopation confuses a beat tracker.
// A tempo the user typed (or a database gave) narrows the search to that tempo.
function globalGrid(on, dur, hint) {
  const o = on.all;
  const N = 1 << 18;
  const bin = (FPS * 60) / N; // bpm per bin
  const mags = new Float64Array(N / 2 + 1);
  new FFT(N).mags(o, 0, new Float64Array(N).fill(1), mags);
  let total = 1e-9;
  for (const v of o) total += v;
  const line = (bpm) => {
    const i = Math.round(bpm / bin);
    return Math.max(mags[i - 1], mags[i], mags[i + 1]) / total;
  };
  let bpm = 0;
  let bs = 0;
  const [from, to] = hint ? [hint * 0.985, hint * 1.015] : [70, 180];
  for (let b = from; b <= to; b += 0.02) {
    const prior = hint ? 1 : Math.exp(-0.5 * Math.pow(Math.log2(b / 122) / 0.8, 2));
    const v = (line(b) + 0.8 * line(2 * b) + 0.8 * line(4 * b) + 0.4 * line(b / 2)) * prior;
    if (v > bs) (bs = v), (bpm = b);
  }
  let p = 60 / bpm;

  // Phase: where do kicks and other hits pile up within a beat?
  const at = (x, t) => {
    const f = (t - ONSET_OFFSET) * FPS;
    const i = Math.floor(f);
    return i < 0 || i + 1 >= x.length ? 0 : x[i] + (x[i + 1] - x[i]) * (f - i);
  };
  const hit = (t) => at(on.all, t) + at(on.low, t) + 0.4 * at(on.snare, t);
  const win = 16;
  const localBest = (t0, period, from, count, range) => {
    let best = 0;
    let top = -1;
    let sum = 0;
    let n = 0;
    for (let d = -range; d <= range; d += 0.004) {
      let v = 0;
      for (let k = 0; k < count; k++) v += hit(t0 + (from + k) * period + d);
      sum += v;
      n++;
      if (v > top) (top = v), (best = d);
    }
    return { d: best, top, contrast: top / (sum / n + 1e-9) };
  };
  const beatsTotal = Math.floor(dur / p);
  let t0 = p / 2 + localBest(p / 2, p, 0, beatsTotal, p / 2).d;
  // Straighten out any tiny tempo error by watching the offset drift.
  let good = 0;
  let windows = 0;
  for (let it = 0; it < 4; it++) {
    const pts = [];
    for (let k = 0; k + win <= Math.floor((dur - t0) / p); k += win / 2) {
      const l = localBest(t0, p, k, win, it ? 0.06 : 0.1);
      if (l.top > win * 0.8 && l.contrast > 1.25) pts.push([k + win / 2, l.d]);
    }
    if (pts.length < 3) {
      if (!hint) return null;
      windows = 0;
      break;
    }
    const mid = median(pts.map((x) => x[1]));
    const tol = it ? 0.03 : 0.07;
    const use = pts.filter((x) => Math.abs(x[1] - mid) < tol);
    windows = pts.length;
    good = pts.filter((x) => Math.abs(x[1] - mid) < 0.022).length;
    const mx = use.reduce((a, x) => a + x[0], 0) / use.length;
    const my = use.reduce((a, x) => a + x[1], 0) / use.length;
    let num = 0;
    let den = 1e-9;
    for (const [x, y] of use) (num += (x - mx) * (y - my)), (den += (x - mx) ** 2);
    const slope = num / den;
    t0 += my - slope * mx;
    p += slope;
  }
  const strength = windows ? good / windows : 0;
  if (strength < 0.6 && !hint) return { strength, period: p };
  const first = t0 - Math.floor(t0 / p) * p;
  const beats = [];
  for (let t = first; t < dur; t += p) beats.push(t);
  return { beats, period: p, strength };
}

// Songs with a beat switch: does the opening or the ending run on a grid of its own?
function findEnds(on, grid, start, end, dur) {
  const hit = (t) => {
    const f = Math.round((t - ONSET_OFFSET) * FPS);
    let m = 0;
    for (let d = -1; d <= 1; d++) m = Math.max(m, (on.all[f + d] || 0) + (on.low[f + d] || 0) + 0.4 * (on.snare[f + d] || 0));
    return m;
  };
  const STEP = 4;
  const cells = Math.max(1, Math.floor((end - start) / STEP));
  // how strongly each few seconds of the song land on a grid
  const fitOf = (period, t0) => {
    const v = new Array(cells).fill(0);
    const c = new Array(cells).fill(0);
    for (let t = t0 - Math.floor((t0 - start) / period) * period; t < end; t += period) {
      const i = Math.floor((t - start) / STEP);
      if (i >= 0 && i < cells) (v[i] += hit(t)), c[i]++;
    }
    return v.map((x, i) => x / Math.max(1, c[i]));
  };
  const main = fitOf(grid.period, grid.beats[0]);
  const sum = (v, i, j) => v.slice(i, j).reduce((x, y) => x + y, 0);
  const gridOf = (t0, secs) => {
    const f0 = Math.max(0, Math.floor(t0 * FPS));
    const cut = (x) => x.subarray(f0, Math.min(x.length, Math.ceil((t0 + secs) * FPS)));
    const g = globalGrid({ all: cut(on.all), low: cut(on.low), snare: cut(on.snare) }, secs, 0);
    return g?.beats ? { period: g.period, strength: g.strength, t0: g.beats[0] + f0 / FPS } : null;
  };
  const look = (side) => {
    let best = null;
    for (const secs of [60, 36]) {
      if (end - start < secs + 20) continue;
      const t0 = side === 'head' ? start : end - secs;
      const g = gridOf(t0, secs);
      if (!g) continue;
      const mine = fitOf(g.period, g.t0);
      const n = Math.round(36 / STEP);
      const [i, j] = side === 'head' ? [0, n] : [cells - n, cells];
      const gain = sum(mine, i, j) / (sum(main, i, j) + 1e-6);
      if (!best || gain > best.gain * 1.03) best = { ...g, mine, gain };
    }
    if (!best) return null;
    // It holds up to the point where the main grid starts fitting better.
    const d = best.mine.map((x, i) => x - main[i]);
    if (side === 'tail') d.reverse();
    let run = 0;
    let top = 0;
    let len = 0;
    d.forEach((x, i) => { if ((run += x) > top) (top = run), (len = i + 1); });
    const wins = d.slice(0, len).filter((x) => x > 0).length / Math.max(1, len);
    // 3 against 4 and the like is the same music counted differently, not a switch
    const ratio = Math.log2(grid.period / best.period);
    const same = [3 / 4, 3 / 2, 4 / 5, 8 / 5, 5 / 4, 5 / 3].some((q) => Math.abs(Math.abs(ratio) - Math.abs(Math.log2(q))) < 0.008);
    if (same || best.gain < 1.4 || best.strength < 0.7 || wins < 0.8 || len * STEP < 24) return null;
    // stay a little clear of the switch itself
    const [from, to] = side === 'head' ? [0, start + (len - 1) * STEP] : [end - (len - 1) * STEP, dur];
    // Fit that part once more by itself; if the tempo then comes out different, it was a guess.
    const secs = Math.min(60, (len - 1) * STEP);
    const g = gridOf(side === 'head' ? start : end - secs, secs);
    if (!g || g.strength < 0.77 || Math.abs(g.period / best.period - 1) > 0.012) return null;
    const beats = [];
    for (let t = g.t0 + Math.ceil((from - g.t0) / g.period) * g.period; t < to; t += g.period) beats.push(t);
    return { beats, period: g.period, strength: g.strength, from, to };
  };
  return { head: look('head'), tail: look('tail') };
}

function looseGrid(beats, dur) {
  let t = beats.map((b) => b.t);
  for (let it = 0; it < 2; it++) t = t.map((v, i) => (i && i < t.length - 1 ? (t[i - 1] + 2 * v + t[i + 1]) / 4 : v));
  const p = median(t.slice(1).map((v, i) => v - t[i])) || 0.5;
  while (t.length && t[0] - p > 0) t.unshift(t[0] - p);
  while (t.length && t[t.length - 1] + p < dur) t.push(t[t.length - 1] + p);
  return { beats: t, period: p };
}

// How often each scale note turns up in major and minor songs (Temperley).
const MAJ = [0.748, 0.06, 0.488, 0.082, 0.67, 0.46, 0.096, 0.715, 0.104, 0.366, 0.057, 0.4];
const MIN = [0.712, 0.084, 0.474, 0.618, 0.049, 0.46, 0.105, 0.747, 0.404, 0.067, 0.133, 0.33];
const NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];

function chromaFrames(mono) {
  const N = 8192;
  const fft = new FFT(N);
  const win = hann(N);
  const mags = new Float64Array(N / 2 + 1);
  const hop = 4410;
  const n = Math.max(1, Math.floor((mono.length - N) / hop) + 1);
  const map = [];
  for (let k = 0; k <= N / 2; k++) {
    const f = (k * SR) / N;
    if (f < 110 || f > 2200) continue;
    const m = 69 + 12 * Math.log2(f / 440);
    const near = Math.round(m);
    if (Math.abs(m - near) < 0.35) map.push([k, ((near % 12) + 12) % 12]);
  }
  const out = new Float32Array(n * 12);
  for (let i = 0; i < n; i++) {
    fft.mags(mono, i * hop, win, mags);
    for (const [k, c] of map)
      if (mags[k] > mags[k - 1] && mags[k] >= mags[k + 1]) out[i * 12 + c] += Math.sqrt(mags[k]);
  }
  return { n, hop: hop / SR, centre: N / 2 / SR, data: out };
}

export const keyInfo = (root, minor) => ({
  name: NAMES[root] + (minor ? ' minor' : ' major'),
  // position on the circle of fifths of the relative major
  fifth: ((minor ? root + 3 : root) * 7) % 12,
  minor,
});
export function parseKey(name) {
  const [note, mode] = String(name).split(' ');
  const root = NAMES.indexOf(note);
  return root < 0 || !['major', 'minor'].includes(mode) ? null : keyInfo(root, mode === 'minor');
}

// Notes from the bass up to the melody, in fifths of a semitone so that songs which
// are not tuned to 440 Hz can be lined up first.
function detectKey(mono) {
  const lp = biquad('lp', 2000);
  const low = filter(filter(mono, lp), lp);
  const D = 4;
  const x = new Float32Array(Math.floor(low.length / D));
  for (let i = 0; i < x.length; i++) x[i] = low[i * D];
  const N = 8192;
  const rate = SR / D;
  const fft = new FFT(N);
  const win = hann(N);
  const m = new Float64Array(N / 2 + 1);
  const BINS = 300; // A0 to A5
  const h = new Float64Array(BINS);
  for (let s = 0; s + N <= x.length; s += 2048) {
    fft.mags(x, s, win, m);
    for (let b = 20; b < 700; b++) {
      if (!(m[b] > m[b - 1] && m[b] >= m[b + 1])) continue;
      const [p, q, r] = [Math.log(m[b - 1] + 1e-12), Math.log(m[b] + 1e-12), Math.log(m[b + 1] + 1e-12)];
      const f = ((b + (0.5 * (p - r)) / (p - 2 * q + r - 1e-12)) * rate) / N;
      const i = Math.round(60 * Math.log2(f / 27.5));
      if (i >= 0 && i < BINS) h[i] += Math.sqrt(m[b]);
    }
  }
  let tune = 0;
  let top = -1;
  for (let o = -2; o <= 2; o++) {
    let s = 0;
    for (let i = o + 5; i < BINS; i += 5) s += h[i];
    if (s > top) (top = s), (tune = o);
  }
  const sum = new Float64Array(12);
  for (let i = 0; i < BINS; i++) {
    const r = (i - tune) / 5;
    const n = Math.round(r);
    sum[(n + 21) % 12] += h[i] * (Math.abs(r - n) < 0.15 ? 1 : 0.5);
  }
  const corr = (prof, r) => {
    const ma = sum.reduce((s, v) => s + v, 0) / 12;
    const mb = prof.reduce((s, v) => s + v, 0) / 12;
    let n = 0, a = 0, b = 0;
    for (let c = 0; c < 12; c++) {
      const u = sum[(c + r) % 12] - ma;
      const v = prof[c] - mb;
      n += u * v;
      a += u * u;
      b += v * v;
    }
    return n / Math.sqrt(a * b + 1e-12);
  };
  const res = [];
  for (let r = 0; r < 12; r++) res.push({ root: r, minor: false, s: corr(MAJ, r) }, { root: r, minor: true, s: corr(MIN, r) });
  res.sort((a, b) => b.s - a.s);
  return { ...keyInfo(res[0].root, res[0].minor), confidence: res[0].s, options: res.slice(0, 3).map((k) => keyInfo(k.root, k.minor).name) };
}

export function analyze(L, R, hint = 0, typed = hint > 0) {
  const n = L.length;
  const dur = n / SR;
  const mono = new Float32Array(n);
  const side = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    mono[i] = (L[i] + R[i]) / 2;
    side[i] = (L[i] - R[i]) / 2;
    peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  }
  const lufs = loudness(L, R);

  // Audible range
  const step = Math.round(SR * 0.02);
  const env = [];
  for (let s = 0; s + step <= n; s += step) {
    let e = 0;
    for (let i = s; i < s + step; i++) e += L[i] * L[i] + R[i] * R[i];
    env.push(10 * Math.log10(e / step / 2 + 1e-12));
  }
  const loud = quantile(env, 0.8);
  let a = env.findIndex((v) => v > loud - 38);
  let z = env.length - 1;
  while (z > 0 && env[z] <= loud - 32) z--;
  a = Math.max(0, a);
  const start = Math.max(0, a * 0.02 - 0.02);
  const end = Math.min(dur, (z + 1) * 0.02 + 0.05);

  const base = {
    version: ANALYSIS_VERSION,
    duration: dur,
    lufs,
    // Even out volume between songs without ever clipping.
    gain: lufs > -69 ? Math.min(Math.pow(10, (-14 - lufs) / 20), 0.97 / (peak + 1e-6), 4) : 1,
    start,
    end,
  };
  const ch = chromaFrames(mono);
  base.key = detectKey(mono);
  if (dur < 15) return { ...base, bpm: 0, steady: false, busy: 0, clarity: 0, pulse: 0, beats: [], downbeat: 0, bars: [] };

  const on = onsetFeatures(mono);
  const bpm0 = estimateTempo(on.all);
  const raw = trackBeats(on.all, bpm0);
  const whole = globalGrid(on, dur, hint);
  const fit = whole?.beats ? whole : fitGrid(raw, bpm0, dur);
  const grid = fit || looseGrid(raw, dur);
  // Everything the planner needs to know about one stretch of music on one grid.
  const describe = (grid, start, end) => {
    const beats = grid.beats;

    // How much stronger are onsets on the grid than between grid points?
    const val = (x, t) => {
      const f = Math.round((t - ONSET_OFFSET) * FPS);
      let m = 0;
      for (let d = -2; d <= 2; d++) m = Math.max(m, x[f + d] || 0);
      return m;
    };
    let onS = 0;
    let avg = 0;
    let cnt = 0;
    let hits = 0;
    for (let i = 0; i < beats.length; i++) {
      if (beats[i] < start || beats[i] > end) continue;
      const v = val(on.all, beats[i]);
      let between = 0;
      for (const q of [0.31, 0.43, 0.57, 0.69]) between += val(on.all, beats[i] + q * grid.period) / 4;
      onS += v;
      avg += between;
      if (v > between + 0.4) hits++;
      cnt++;
    }
    const clarity = cnt ? (onS - avg) / cnt : 0;
    const pulse = cnt ? hits / cnt : 0; // share of beats that are actually played

    // Downbeat: kick on 1, snare on 2 and 4, chords changing on 1.
    const chAt = (t0, t1) => {
      const v = new Float64Array(12);
      const i0 = Math.max(0, Math.round((t0 - ch.centre) / ch.hop));
      const i1 = Math.max(i0 + 1, Math.round((t1 - ch.centre) / ch.hop));
      for (let i = i0; i < i1 && i < ch.n; i++) for (let c = 0; c < 12; c++) v[c] += ch.data[i * 12 + c];
      const m = Math.hypot(...v) + 1e-9;
      return v.map((x) => x / m);
    };
    const dist = (x, y) => {
      let s = 0;
      for (let i = 0; i < x.length; i++) s += (x[i] - y[i]) ** 2;
      return Math.sqrt(s);
    };
    const P = grid.period;
    const bandMean = (t0, t1) => {
      const v = new Float64Array(on.NB);
      const f0 = Math.max(0, Math.round((t0 - ONSET_OFFSET) * FPS) + 2);
      const f1 = Math.min(on.n, Math.round((t1 - ONSET_OFFSET) * FPS) - 2);
      for (let f = f0; f < f1; f += 2) for (let k = 0; k < on.NB; k++) v[k] += (2 * on.bands[f * on.NB + k]) / (f1 - f0);
      return v;
    };
    const kick = [0, 0, 0, 0];
    const snr = [0, 0, 0, 0];
    const chg = [0, 0, 0, 0];
    const num = [0, 0, 0, 0];
    const sect = [0, 0, 0, 0];
    for (let i = 2; i < beats.length - 2; i++) {
      if (beats[i] < start || beats[i] > end) continue;
      const m = i % 4;
      num[m]++;
      kick[m] += val(on.low, beats[i]);
      snr[m] += val(on.snare, beats[i]);
      chg[m] += dist(chAt(beats[i] - 2 * P, beats[i]), chAt(beats[i], beats[i] + 2 * P));
      // New sections start on a downbeat, so big changes in sound point to it.
      if (i >= 8 && i + 8 < beats.length) sect[m] += dist(bandMean(beats[i] - 4 * P, beats[i]), bandMean(beats[i], beats[i] + 4 * P)) ** 4;
    }
    const z4 = (v) => {
      const x = v.map((s, i) => s / Math.max(1, num[i]));
      const mu = (x[0] + x[1] + x[2] + x[3]) / 4;
      return x.map((s) => (s - mu) / (Math.abs(mu) + 1e-6));
    };
    const zk = z4(kick);
    const zs = z4(snr);
    const zc = z4(chg);
    const zx = z4(sect);
    let downbeat = 0;
    let bd = -Infinity;
    for (let m = 0; m < 4; m++) {
      const back = 0.5 * (zs[(m + 1) % 4] + zs[(m + 3) % 4]);
      // Fast songs are often felt in half time, with the snare on 3.
      const snare = P < 0.5 ? Math.max(back, 0.8 * zs[(m + 2) % 4]) : back;
      const s = zk[m] + 0.3 * zk[(m + 2) % 4] + snare + 3 * zc[m] + 0.8 * clamp(zx[m], -1, 1.5);
      if (s > bd) (bd = s), (downbeat = m);
    }

    // Per-bar features
    const bpA = biquad('hp', 300);
    const bpB = biquad('lp', 3400);
    const mBand = filter(filter(mono, bpA), bpB);
    const sBand = filter(filter(side, bpA), bpB);
    const bars = [];
    const vecs = [];
    for (let b = downbeat; b + 4 < beats.length; b += 4) {
      const s0 = Math.max(0, Math.round(beats[b] * SR));
      const s1 = Math.min(n, Math.round(beats[b + 4] * SR));
      let e = 0, m = 0, s = 0;
      for (let i = s0; i < s1; i += 2) {
        e += L[i] * L[i] + R[i] * R[i];
        m += mBand[i] * mBand[i];
        s += sBand[i] * sBand[i];
      }
      const len = Math.max(1, (s1 - s0) / 2);
      const v = new Float64Array(on.NB + 12);
      const f0 = Math.max(0, Math.round(beats[b] * FPS));
      const f1 = Math.min(on.n, Math.round(beats[b + 4] * FPS));
      for (let f = f0; f < f1; f++) for (let k = 0; k < on.NB; k++) v[k] += on.bands[f * on.NB + k] / (f1 - f0);
      const c = chAt(beats[b], beats[b + 4]);
      for (let k = 0; k < 12; k++) v[on.NB + k] = c[k];
      vecs.push(v);
      bars.push({
        beat: b,
        db: 10 * Math.log10(e / len / 2 + 1e-12) - loud,
        lead: 10 * Math.log10(Math.max(0, m - s) / len + 1e-12),
      });
    }
    const leadTop = quantile(bars.map((b) => b.lead), 0.85);
    const mean = (i, j) => {
      const v = new Float64Array(on.NB + 12);
      const lo = Math.max(0, i);
      const hi = Math.min(vecs.length, j);
      for (let k = lo; k < hi; k++) for (let c = 0; c < v.length; c++) v[c] += vecs[k][c] / (hi - lo);
      return v;
    };
    bars.forEach((b, i) => {
      b.lead = clamp(1 + (b.lead - leadTop) / 14, 0, 1);
      b.nov = i >= 2 && i <= bars.length - 2 ? dist(mean(i - 4, i), mean(i, i + 4)) : 0;
    });
    const nTop = quantile(bars.map((b) => b.nov), 0.95) + 1e-6;
    const phase = [0, 0, 0, 0];
    bars.forEach((b, i) => {
      b.nov = clamp(b.nov / nTop, 0, 1);
      phase[i % 4] += b.nov ** 2;
    });
    const phrase = phase.indexOf(Math.max(...phase));

    const r = (v, d = 4) => Number(v.toFixed(d));
    return {
      bpm: 60 / P,
      strength: grid.strength ?? 0,
      clarity,
      pulse,
      beats: beats.map((t) => r(t, 5)),
      downbeat,
      cues: { kick: zk, snare: zs, chords: zc, sections: zx },
      phrase,
      bars: bars.map((b) => ({ beat: b.beat, db: r(b.db, 2), lead: r(b.lead, 3), nov: r(b.nov, 3) })),
    };
  };

  const out = {
    ...base,
    ...describe(grid, start, end),
    steady: !!fit && (!hint || fit.strength >= 0.35),
    busy: on.busy,
    strength: fit?.strength ?? whole?.strength ?? 0,
  };
  // A typed tempo is taken to hold for the whole song.
  if (!typed) {
    const { head, tail } = findEnds(on, grid, start, end, dur);
    if (head) out.head = { ...describe(head, start, head.to), steady: true, to: head.to };
    if (tail) out.tail = { ...describe(tail, tail.from, end), steady: true, from: tail.from };
  }
  return out;
}
