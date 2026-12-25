// The transition moves. Leads play over the last beats before the drop, exits
// shape the old song after it. Everything is made from the two songs themselves.
import { SR, biquad, clamp, filter } from './dsp.js';

const smooth = (x) => {
  const v = clamp(x, 0, 1);
  return v * v * (3 - 2 * v);
};
const EDGE = Math.round(0.005 * SR);

// Smooth lookup between samples, for playing at any speed or backwards.
export function read(x, p) {
  const i = Math.floor(p);
  if (i < 1 || i + 2 >= x.length) return 0;
  const f = p - i;
  const [a, b, c, d] = [x[i - 1], x[i], x[i + 1], x[i + 2]];
  return b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)));
}

// Sweepable filter. mode 0 low-pass, 1 band-pass, 2 high-pass.
export function sweep(sig, from, to, mode, freq, q, amount = () => 1) {
  const k = 1 / q;
  for (const c of ['L', 'R']) {
    const x = sig[c];
    let s1 = 0;
    let s2 = 0;
    let g = 0;
    let wet = 0;
    for (let i = Math.max(0, from); i < to && i < x.length; i++) {
      if ((i - from) % 32 === 0) {
        g = Math.tan((Math.PI * clamp(freq(i / SR), 20, 19000)) / SR);
        wet = amount(i / SR);
      }
      const hp = (x[i] - (g + k) * s1 - s2) / (1 + g * (g + k));
      const bp = g * hp + s1;
      const lp = g * bp + s2;
      s1 = g * hp + bp;
      s2 = g * bp + lp;
      x[i] += wet * ((mode === 0 ? lp : mode === 1 ? bp * k : hp) - x[i]);
    }
  }
}

// Eight-line feedback reverb.
export function reverb(L, R, secs = 2.4, damp = 0.35) {
  const n = L.length;
  const sizes = [1557, 1617, 1491, 1422, 1277, 1356, 1188, 1116].map((v) => Math.round(v * 1.45));
  const lines = sizes.map((s) => new Float32Array(s));
  const fb = sizes.map((s) => Math.pow(0.001, s / SR / secs));
  const lp = new Float64Array(8);
  const idx = new Int32Array(8);
  const out = { L: new Float32Array(n), R: new Float32Array(n) };
  const v = new Float64Array(8);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < 8; k++) {
      lp[k] += (1 - damp) * (lines[k][idx[k]] - lp[k]);
      v[k] = lp[k];
      sum += v[k];
    }
    sum *= 0.25;
    for (let k = 0; k < 8; k++) {
      lines[k][idx[k]] = (k & 1 ? R[i] : L[i]) * 0.35 + (v[k] - sum) * fb[k];
      if (++idx[k] === sizes[k]) idx[k] = 0;
    }
    out.L[i] = v[0] + v[2] - v[4] + v[6];
    out.R[i] = v[1] - v[3] + v[5] + v[7];
  }
  return out;
}

const energy = (x, a, b) => {
  let e = 0;
  for (let i = Math.max(0, a); i < b && i < x.length; i++) e += x[i] * x[i];
  return Math.sqrt(e / Math.max(1, b - a));
};

// Replace a stretch of a signal, with tiny fades so the edits never click.
function put(sig, s0, s1, fn) {
  const L = new Float32Array(s1 - s0);
  const R = new Float32Array(s1 - s0);
  for (let i = 0; i < L.length; i++) [L[i], R[i]] = fn(i);
  for (let i = 0; i < L.length; i++) {
    const g = Math.min(1, i / EDGE, (L.length - i) / EDGE);
    sig.L[s0 + i] = sig.L[s0 + i] * (1 - g) + L[i] * g;
    sig.R[s0 + i] = sig.R[s0 + i] * (1 - g) + R[i] * g;
  }
}

// After chopping, bring the signal back to full level without a click.
function resume(sig, s1, e) {
  for (let i = 0; i < EDGE; i++) {
    const g = e + ((1 - e) * i) / EDGE;
    sig.L[s1 + i] *= g;
    sig.R[s1 + i] *= g;
  }
}

// Repeats of one source spot: cells are lengths in beats.
function cells(ctx, w, lens, { rate = () => 1, level = () => 1, src } = {}) {
  const { a, T, half } = ctx;
  const from = src ?? T(half - w);
  const dry = { L: a.L.slice(), R: a.R.slice() };
  let pos = half - w;
  lens.forEach((len, k) => {
    const s0 = T(pos);
    const s1 = T(pos + len);
    ctx.cuts.push(s0 / SR);
    const r = rate(k, lens.length);
    const g = level(k, lens.length);
    put(a, s0, s1, (i) => [g * read(dry.L, from + i * r), g * read(dry.R, from + i * r)]);
    pos += len;
  });
}

const times = (n, v) => Array(n).fill(v);
const ROLLS = [
  [2, [0.5, 0.5, 0.25, 0.25, 0.25, 0.25]],
  [4, [1, 1, 0.5, 0.5, ...times(4, 0.25)]],
  [4, [0.75, 0.75, 0.5, 0.75, 0.75, 0.25, 0.25]],
  [2, [0.5, 0.5, 0.25, 0.25, ...times(4, 0.125)]],
  [4, [1.5, 1.5, 0.5, 0.5]],
];
const GATES = ['x.x.xx.xx.xxx.xx', 'xx.xx.x.xx.xx.x.', 'x..x..x.x..x.xx.', 'x.xxx.x.x.xxxxxx'];
const RIDES = ['..x...x...x..xx.', '..xx....x.x.....', 'x..x..x...x..x..'];

// ctx: a, b (stretched, unfiltered), T(beat) -> sample, half, song A + its
// source beat positions, plan, cuts[]. Returns how many beats the move covers
// and what the mixer should do around it.
export const leads = {
  none: () => ({ beats: 0 }),
  under: (ctx) => {
    const { a, b, T, half } = ctx;
    const from = Math.max(0, half - 16);
    const s0 = T(from);
    const s1 = T(half);
    const x = (t) => clamp((t * SR - s0) / (s1 - s0), 0, 1);
    sweep(a, s0, s1, 0, (t) => 17000 * Math.pow(260 / 17000, smooth(x(t) * 1.15)), 1.1, (t) => smooth(x(t) * 8));
    sweep(b, 0, s1, 0, () => 420, 0.9);
    // surface: open up in the last half beat so it breathes into the drop
    return { beats: half - from, keepLow: true };
  },
  thin: (ctx) => {
    // the beat drains away and the room gets bigger, until the new song walks in
    const { a, T, half } = ctx;
    const w = Math.min(8, half);
    const [s0, s1] = [T(half - w), T(half)];
    const x = (i) => clamp((i - s0) / (s1 - s0), 0, 1);
    const wet = reverb(a.L.slice(s0, s1), a.R.slice(s0, s1), 3);
    sweep(a, s0, s1, 2, (t) => 30 * Math.pow(420 / 30, smooth(x(t * SR) * 1.2)), 0.7, (t) => smooth(x(t * SR) * 6));
    for (const c of ['L', 'R'])
      for (let i = s0; i < s1; i++) a[c][i] = a[c][i] * (1 - 0.35 * x(i)) + 0.55 * wet[c][i - s0] * smooth(x(i) * 1.3) * Math.min(1, (s1 - i) / EDGE);
    for (let i = 0; i < EDGE; i++) {
      const g = 0.65 + (0.35 * i) / EDGE;
      a.L[s1 + i] *= g;
      a.R[s1 + i] *= g;
    }
    return { beats: w, thin: Math.min(4, w) };
  },
  swell: (ctx) => {
    const { b, T, half } = ctx;
    const w = ctx.plan.variant % 2 ? 4 : 8;
    const s0 = T(half - w);
    const s1 = T(half);
    const n = s1 - s0;
    // reverb of the new song's first hit, turned backwards
    const hit = Math.min(T(half + 1) - s1, n);
    const hp = biquad('hp', 260);
    const L = filter(b.L.slice(s1, s1 + n).map((v, i) => (i < hit ? v : 0)), hp);
    const R = filter(b.R.slice(s1, s1 + n).map((v, i) => (i < hit ? v : 0)), hp);
    const wet = reverb(L, R, 3.2, 0.25);
    const ref = energy(ctx.a.L, s0, s1) || 0.1;
    const top = energy(wet.L, 0, Math.round(n * 0.25)) || 1;
    const g = Math.min(12, (0.95 * ref) / top);
    ctx.layer = (m, amp) => {
      for (let i = 0; i < n; i++) {
        const e = Math.pow(i / n, 1.6) * Math.min(1, (n - i) / 400) * g * amp;
        m.L[s0 + i] += wet.L[n - 1 - i] * e;
        m.R[s0 + i] += wet.R[n - 1 - i] * e;
      }
    };
    return { beats: Math.min(4, w), duck: 0.55, thin: 1 };
  },
  stutter: (ctx) => {
    const [w, lens] = ROLLS[ctx.plan.variant % ROLLS.length];
    cells(ctx, w, lens);
    return { beats: w, thin: Math.min(2, w) };
  },
  triplet: (ctx) => {
    cells(ctx, 4, [...times(6, 1 / 3), ...times(12, 1 / 6)], { level: (k, n) => 0.75 + (0.3 * k) / n });
    return { beats: 4, thin: 2 };
  },
  climb: (ctx) => {
    const st = ctx.plan.variant % 2 ? 12 : 7;
    cells(ctx, 4, [1, 1, 0.5, 0.5, ...times(4, 0.25)], { rate: (k, n) => Math.pow(2, (st * Math.max(0, k - 1)) / (n - 2) / 12) });
    return { beats: 4, thin: 3 };
  },
  dive: (ctx) => {
    cells(ctx, 4, [1, 1, 0.5, 0.5, 0.5, 0.5], { rate: (k) => Math.pow(2, -[0, 2, 4, 7, 9, 12][k] / 12) });
    return { beats: 4, thin: 1 };
  },
  reverse: (ctx) => {
    const { a, T, half } = ctx;
    const w = ctx.plan.variant % 3 ? 2 : 4;
    const [s0, s1] = [T(half - w), T(half)];
    const dry = { L: a.L.slice(s0, s1), R: a.R.slice(s0, s1) };
    const n = s1 - s0;
    ctx.cuts.push(s0 / SR);
    put(a, s0, s1, (i) => {
      const g = 0.45 + 0.65 * (i / n) ** 1.5;
      return [g * dry.L[n - 1 - i], g * dry.R[n - 1 - i]];
    });
    return { beats: w, thin: 0.6 };
  },
  tape: (ctx) => {
    const { a, T, half } = ctx;
    const w = [2, 3, 1.5][ctx.plan.variant % 3];
    const [s0, s1] = [T(half - w), T(half)];
    const n = s1 - s0;
    const dry = { L: a.L.slice(), R: a.R.slice() };
    ctx.cuts.push(s0 / SR);
    let p = s0;
    put(a, s0, s1, (i) => {
      const x = i / (n * 0.86);
      if (x >= 1) return [0, 0];
      p += Math.pow(1 - x, 0.85);
      const g = Math.min(1, (1 - x) * 5);
      return [g * read(dry.L, p), g * read(dry.R, p)];
    });
    return { beats: w, hush: true, keepLow: true };
  },
  spin: (ctx) => {
    const { a, T, half, song, srcBeat } = ctx;
    const w = 2;
    const [s0, s1] = [T(half - w), T(half)];
    const n = s1 - s0;
    let p = srcBeat(half - w) * SR;
    const lp = biquad('lp', 9000);
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    ctx.cuts.push(s0 / SR);
    for (let i = 0; i < n; i++) {
      const x = i / (n * 0.92);
      if (x >= 1) break;
      // a hand grabs the record, throws it back, and it runs out
      p += x < 0.06 ? 1 - x / 0.06 : -5.5 * Math.sin(Math.PI * Math.pow((x - 0.06) / 0.94, 0.55));
      const g = Math.min(1, (1 - x) * 2.2) * 0.9;
      L[i] = g * read(song.L, p);
      R[i] = g * read(song.R, p);
    }
    const [fl, fr] = [filter(L, lp), filter(R, lp)];
    put(a, s0, s1, (i) => [fl[i], fr[i]]);
    return { beats: w, hush: true, thin: 1.8 };
  },
  scratch: (ctx) => {
    const { a, b, T, half } = ctx;
    const w = 2;
    const [s0, s1] = [T(half - w), T(half)];
    const beat = (s1 - s0) / w;
    // hand strokes: [length in beats, direction]; 0 is the fader closed
    const sets = [
      [[0.25, 1], [0.25, -1], [0.125, 1], [0.125, -1], [0.25, 1], [0.25, -1], [0.125, 1], [0.125, -1], [0.125, 1], [0.125, -1], [0.25, 0]],
      [[0.5, 1], [0.25, -1], [0.25, 1], [0.25, -1], [0.25, 1], [0.125, -1], [0.125, 1], [0.25, 0]],
      [[1 / 3, 1], [1 / 3, -1], [1 / 3, 1], [1 / 3, -1], [1 / 6, 1], [1 / 6, -1], [1 / 3, 0]],
    ];
    const origin = s1 + Math.round(0.01 * SR);
    const src = { L: b.L.slice(s1, s1 + SR * 2), R: b.R.slice(s1, s1 + SR * 2) };
    const L = new Float32Array(s1 - s0);
    const R = new Float32Array(s1 - s0);
    let o = 0;
    let at = 0;
    for (const [len, dir] of sets[ctx.plan.variant % sets.length]) {
      const n = Math.round(len * beat);
      ctx.cuts.push((s0 + o) / SR);
      const reach = Math.min(0.2 * SR, n * 1.1);
      const start = at;
      const end = dir > 0 ? reach : dir < 0 ? 0 : at;
      for (let i = 0; i < n && o + i < L.length; i++) {
        const x = i / n;
        const p = start + (end - start) * smooth(x);
        const speed = Math.min(1, Math.sin(Math.PI * x) * 1.6);
        L[o + i] = dir ? speed * read(src.L, p + origin - s1) : 0;
        R[o + i] = dir ? speed * read(src.R, p + origin - s1) : 0;
      }
      at = end;
      o += n;
    }
    const ref = energy(a.L, s0, s1) || 0.1;
    const g = Math.min(4, (0.9 * ref) / (energy(L, 0, L.length) || 1));
    const hp = biquad('hp', 180);
    const [fl, fr] = [filter(L, hp), filter(R, hp)];
    ctx.layer = (m, amp) => {
      for (let i = 0; i < fl.length; i++) {
        const e = g * amp * Math.min(1, i / EDGE, (fl.length - i) / EDGE);
        m.L[s0 + i] += fl[i] * e;
        m.R[s0 + i] += fr[i] * e;
      }
    };
    return { beats: w, hush: true, thin: 2, duck: 0.35 };
  },
  gate: (ctx) => {
    const { a, b, T, half, plan } = ctx;
    const w = Math.min(half, plan.variant % 2 ? 8 : 4);
    const pat = GATES[plan.variant % GATES.length].slice(w === 8 ? 0 : 8);
    const step = w === 8 ? 0.5 : 0.5;
    let env = 1;
    let envB = 0;
    const answer = plan.tease && !plan.jump;
    for (let k = 0; k < w / step; k++) {
      const on = pat[k % pat.length] === 'x';
      const s0 = T(half - w + k * step);
      const s1 = T(half - w + (k + 1) * step);
      if (!on) ctx.cuts.push(s0 / SR);
      const close = s0 + Math.round((s1 - s0) * 0.82);
      for (let i = s0; i < s1; i++) {
        env += ((on && i < close ? 1 : 0) - env) * 0.012;
        a.L[i] *= env;
        a.R[i] *= env;
        if (answer) {
          envB += ((on ? 0.25 : 1.5) - envB) * 0.012;
          b.L[i] *= envB;
          b.R[i] *= envB;
        }
      }
    }
    resume(a, T(half), env);
    if (answer) resume(b, T(half), envB);
    return { beats: w, thin: Math.min(3, w), lift: answer };
  },
  trade: (ctx) => {
    const { a, b, T, half } = ctx;
    const turns = half >= 16 && ctx.plan.variant % 2 ? [2, 2, 1, 1, 0.5, 0.5, 0.5, 0.5] : [1, 1, 1, 1, 1, 1, 0.5, 0.5, 0.5, 0.5];
    const w = turns.reduce((s, v) => s + v, 0);
    let pos = half - w;
    let e = 1;
    turns.forEach((len, k) => {
      const mine = k % 2 === 0;
      const [s0, s1] = [T(pos), T(pos + len)];
      ctx.cuts.push(s0 / SR);
      for (let i = s0; i < s1; i++) {
        e += ((mine ? 1 : 0) - e) * 0.01;
        a.L[i] *= e;
        a.R[i] *= e;
        b.L[i] *= 1 - e;
        b.R[i] *= 1 - e;
      }
      pos += len;
    });
    resume(a, T(half), e);
    resume(b, T(half), 1 - e);
    return { beats: w, open: true, keepLow: true };
  },
  blackout: (ctx) => {
    const { a, T, half } = ctx;
    const w = [1, 2, 0.5][ctx.plan.variant % 3];
    const [s0, s1] = [T(half - w), T(half)];
    ctx.cuts.push(s0 / SR);
    put(a, s0, s1, () => [0, 0]);
    ctx.throwAt = half - w;
    return { beats: w, hush: true, keepLow: true };
  },
};

// Exits get the old song after the drop, already filtered and faded.
export const exits = {
  fade: () => {},
  echo: () => {},
  wash: () => {},
  stop: () => {},
  pad: () => {}, // the mixer holds the chord, see render.mjs
  haze: ({ a, T, half, n }) => {
    // an old cassette: dull, a little unsteady in pitch
    const [s0, s1] = [T(half), T(n)];
    const dry = { L: a.L.slice(), R: a.R.slice() };
    const depth = 0.0016 * SR;
    for (let i = s0; i < s1; i++) {
      const t = (i - s0) / SR;
      const d = depth * smooth(t * 1.5) * (1 - 0.7 * Math.cos(2 * Math.PI * 0.6 * t) - 0.3 * Math.cos(2 * Math.PI * 1.7 * t));
      a.L[i] = read(dry.L, i - d);
      a.R[i] = read(dry.R, i - d);
    }
    sweep(a, s0, s1, 0, (t) => 2600 - 1500 * smooth((t * SR - s0) / (s1 - s0)), 0.75, (t) => smooth((t * SR - s0) / (0.25 * SR)));
  },
  orbit: ({ a, T, half, n }) => {
    const [s0, s1] = [T(half), T(n)];
    let ph = 0;
    for (let i = s0; i < s1; i++) {
      const x = (i - s0) / (s1 - s0);
      const beat = (T(half + 1) - s0) || 1;
      ph += ((2 * Math.PI) / (beat * 4)) * (1 + 2 * x);
      const d = Math.min(1, x * 6) * 0.95;
      const p = Math.sin(ph) * d;
      const m = (a.L[i] + a.R[i]) * 0.5;
      const back = 1 + d * (0.35 - 0.25 * (0.5 - 0.5 * Math.cos(ph))); // quieter behind you
      a.L[i] = back * (a.L[i] * (1 - d) + m * d * Math.SQRT2 * Math.cos(((1 + p) * Math.PI) / 4));
      a.R[i] = back * (a.R[i] * (1 - d) + m * d * Math.SQRT2 * Math.sin(((1 + p) * Math.PI) / 4));
    }
  },
  radio: ({ a, T, half, n }) => {
    const [s0, s1] = [T(half), T(n)];
    const inn = (t) => smooth((t * SR - s0) / (0.04 * SR));
    sweep(a, s0, s1, 1, () => 1500, 0.8, inn);
    sweep(a, s0, s1, 2, () => 450, 0.7, inn);
    let hl = 0;
    let hr = 0;
    for (let i = s0; i < s1; i++) {
      if ((i - s0) % 4 === 0) {
        hl = Math.round(Math.tanh(a.L[i] * 3) * 40) / 40;
        hr = Math.round(Math.tanh(a.R[i] * 3) * 40) / 40;
      }
      const w = 0.75 * inn(i / SR);
      a.L[i] += w * (hl * 0.95 - a.L[i]);
      a.R[i] += w * (hr * 0.95 - a.R[i]);
    }
  },
  jet: ({ a, T, half, n }) => {
    const [s0, s1] = [T(half), T(n)];
    const size = 1024;
    for (const [c, off] of [['L', 0], ['R', 0.6]]) {
      const buf = new Float32Array(size);
      const x = a[c];
      for (let i = s0; i < s1; i++) {
        const u = (i - s0) / (s1 - s0);
        const lfo = 0.5 - 0.5 * Math.cos(2 * Math.PI * u * 2 + off);
        const d = 12 + 420 * lfo * lfo;
        const p = i - d;
        const k = Math.floor(p);
        const f = p - k;
        const at = (q) => buf[((q % size) + size) % size];
        const del = at(k) * (1 - f) + at(k + 1) * f;
        buf[i % size] = x[i] + del * 0.62;
        x[i] = x[i] * (1 - 0.35 * Math.min(1, u * 20)) + del * 0.7 * Math.min(1, u * 20);
      }
    }
  },
  chops: ({ a, T, half, n, plan, cuts }) => {
    const pat = RIDES[plan.variant % RIDES.length];
    let env = 1;
    for (let k = 0; k < (n - half) * 2; k++) {
      const on = pat[k % pat.length] === 'x';
      const [s0, s1] = [T(half + k / 2), T(half + (k + 1) / 2)];
      if (on) cuts.push(s0 / SR);
      const close = s0 + (s1 - s0) * 0.8;
      for (let i = s0; i < s1; i++) {
        env += ((on && i < close ? 1.7 : 0) - env) * 0.01;
        a.L[i] *= env;
        a.R[i] *= env;
      }
    }
  },
  sink: ({ a, T, n, half, cuts }) => {
    const w = Math.min(8, (n - half) / 2);
    const [s0, s1] = [T(n - w), T(n)];
    const len = s1 - s0;
    const dry = { L: a.L.slice(), R: a.R.slice() };
    cuts.push(s0 / SR);
    let p = s0;
    put(a, s0, s1, (i) => {
      const x = i / len;
      p += Math.pow(1 - x, 0.8);
      const g = Math.min(1, (1 - x) * 3);
      return [g * read(dry.L, p), g * read(dry.R, p)];
    });
  },
};
