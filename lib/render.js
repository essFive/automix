// Renders a planned transition to audio.
//
// The result is a clip that starts as an exact copy of song A and ends as an
// exact copy of song B, so the player can splice A -> clip -> B with no seam.
import { SR, biquad, clamp, filter, splitBands } from './dsp.js';
import { exits, leads, read, reverb, sweep } from './moves.js';

const N = 2048; // stretch frame
const H = N / 2;
const S = 480; // search range, about 11 ms

const smooth = (x) => {
  const v = clamp(x, 0, 1);
  return v * v * (3 - 2 * v);
};
const eqIn = (x) => Math.sin((clamp(x, 0, 1) * Math.PI) / 2);
const eqOut = (x) => Math.cos((clamp(x, 0, 1) * Math.PI) / 2);

const HANN = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));

// Tempo change without pitch change (WSOLA). srcAt maps output seconds to
// source seconds. Returns the exact source samples at both ends for splicing.
export function stretch(song, srcAt, frames) {
  const { L, R } = song;
  const len = L.length;
  const outLen = frames * H;
  const oL = new Float32Array(outLen);
  const oR = new Float32Array(outLen);
  const at = (i) => (i >= 0 && i < len ? L[i] + R[i] : 0);
  const ref = new Float32Array(H);
  const want = (k) => Math.round(srcAt((k * H + H) / SR) * SR) - H;
  let pos = want(-1);
  const startSrc = pos + H;
  for (let k = -1; k < frames; k++) {
    if (k >= 0) {
      const natural = pos + H;
      const w = want(k);
      if (k === 0 || k >= frames - 2) pos = natural;
      else {
        let er = 1e-9;
        for (let i = 0; i < H; i += 2) (ref[i] = at(natural + i)), (er += ref[i] * ref[i]);
        const score = (d) => {
          let c = 0;
          let e = 1e-9;
          for (let i = 0; i < H; i += 4) {
            const v = at(w + d + i);
            c += v * ref[i];
            e += v * v;
          }
          return (c * 2) / Math.sqrt(e * 2 * er) - 0.12 * (d / S) ** 2;
        };
        let bd = 0;
        let bs = -Infinity;
        for (let d = -S; d <= S; d += 6) {
          const s = score(d);
          if (s > bs) (bs = s), (bd = d);
        }
        const c0 = bd;
        for (let d = c0 - 5; d <= c0 + 5; d++) {
          const s = score(d);
          if (s > bs) (bs = s), (bd = d);
        }
        const nat = natural - w;
        if (Math.abs(nat) <= S && score(nat) >= bs) bd = nat;
        pos = w + bd;
      }
    }
    for (let i = 0; i < N; i++) {
      const o = k * H + i;
      if (o < 0 || o >= outLen) continue;
      const s = pos + i;
      if (s < 0 || s >= len) continue;
      oL[o] += L[s] * HANN[i];
      oR[o] += R[s] * HANN[i];
    }
  }
  return { L: oL, R: oR, startSrc, endSrc: pos + H };
}

function beatMap(out, src) {
  let i = 0;
  const last = out.length - 1;
  const p0 = (src[1] - src[0]) / (out[1] - out[0]);
  const p1 = (src[last] - src[last - 1]) / (out[last] - out[last - 1]);
  return (t) => {
    if (t <= out[0]) return src[0] + (t - out[0]) * p0;
    if (t >= out[last]) return src[last] + (t - out[last]) * p1;
    while (i > 0 && out[i] > t) i--;
    while (out[i + 1] < t) i++;
    return src[i] + ((t - out[i]) / (out[i + 1] - out[i])) * (src[i + 1] - src[i]);
  };
}

function extend(beats, count) {
  const b = [...beats];
  while (b.length < count) b.push(2 * b[b.length - 1] - b[b.length - 2]);
  return b;
}

// gains(t) -> [low, mid, high]
function applyBands(sig, gains, amp) {
  for (const c of ['L', 'R']) {
    const x = sig[c];
    const b = splitBands(x);
    let g0 = gains(0);
    for (let i = 0; i < x.length; i += 32) {
      const g1 = gains((i + 32) / SR);
      for (let k = 0; k < 32 && i + k < x.length; k++) {
        const f = k / 32;
        const g = (n) => g0[n] + (g1[n] - g0[n]) * f;
        x[i + k] = amp * (b.low[i + k] * g(0) + b.mid[i + k] * g(1) + b.high[i + k] * g(2));
      }
      g0 = g1;
    }
  }
}

function addEcho(dst, src, send, delaySecs, feedback, fadeFrom, fadeTo) {
  const d = Math.round(delaySecs * SR);
  const hp = biquad('hp', 350);
  const lp = biquad('lp', 4500);
  const n = dst.L.length;
  const wet = {};
  for (const c of ['L', 'R']) {
    const s = new Float32Array(n);
    for (let i = 0; i < n; i++) s[i] = src[c][i] * send(i / SR);
    wet[c] = filter(filter(s, hp), lp);
  }
  const bl = new Float32Array(n);
  const br = new Float32Array(n);
  for (let i = d; i < n; i++) {
    // cross-feed gives the repeats some width
    bl[i] = wet.L[i - d] + feedback * (0.7 * bl[i - d] + 0.3 * br[i - d]);
    br[i] = wet.R[i - d] + feedback * (0.7 * br[i - d] + 0.3 * bl[i - d]);
    const f = 1 - smooth((i / SR - fadeFrom) / (fadeTo - fadeFrom));
    dst.L[i] += bl[i] * f;
    dst.R[i] += br[i] * f;
  }
}

// Transparent look-ahead limiter; does nothing below the ceiling.
function limit(sig, ceiling = 0.98) {
  const n = sig.L.length;
  const W = 220;
  const g = new Float32Array(n).fill(1);
  let hit = false;
  for (let i = 0; i < n; i++) {
    const p = Math.max(Math.abs(sig.L[i]), Math.abs(sig.R[i]));
    if (p > ceiling) {
      hit = true;
      const v = ceiling / p;
      for (let k = Math.max(0, i - W); k <= Math.min(n - 1, i + W); k++) if (v < g[k]) g[k] = v;
    }
  }
  if (!hit) return;
  let s = 0;
  const at = (i) => (i < 0 || i >= n ? 1 : g[i]);
  for (let i = -W; i <= W; i++) s += at(i);
  for (let i = 0; i < n; i++) {
    const v = Math.min(1, s / (2 * W + 1));
    sig.L[i] *= v;
    sig.R[i] *= v;
    s += at(i + W + 1) - at(i - W);
  }
}

function mix(a, b) {
  const L = new Float32Array(a.L.length);
  const R = new Float32Array(a.L.length);
  for (let i = 0; i < L.length; i++) {
    L[i] = a.L[i] + b.L[i];
    R[i] = a.R[i] + b.R[i];
  }
  return { L, R };
}

const at = (beats, x) => {
  const i = Math.min(Math.floor(x), beats.length - 2);
  return beats[i] + (x - i) * (beats[i + 1] - beats[i]);
};

// Plays a step list (see plan.mjs) on the output beat grid. Every jump starts a
// fresh stretch exactly on its source beat, so loops and stutters stay punchy.
function playSteps(song, steps, src, out, frames) {
  const runs = [];
  let o = 0;
  for (const [from, len] of steps) {
    const last = runs[runs.length - 1];
    if (last && from !== null && last.s !== null && Math.abs(last.s + last.len - from) < 1e-6) last.len += len;
    else runs.push({ o, s: from, len });
    o += len;
  }
  const FADE = 0.006;
  const start = runs.map((r, i) => (i ? Math.round((at(out, r.o) - FADE) * SR) : 0));
  const tailRun = start[start.length - 1];
  const n = frames ? tailRun + frames * H : null;
  const total = n ?? 0;
  return {
    tailRun,
    render(len) {
      const size = total || len;
      const L = new Float32Array(size);
      const R = new Float32Array(size);
      const fade = Math.round(FADE * SR);
      let startSrc = 0;
      let endSrc = 0;
      runs.forEach((r, i) => {
        if (r.s === null) return;
        const s0 = start[i];
        const lastRun = i === runs.length - 1;
        const s1 = lastRun ? size : start[i + 1] + fade;
        // beat map for this run, in seconds from its own start
        const xs = [r.o];
        for (let k = Math.floor(r.o) + 1; k < r.o + r.len - 1e-6; k++) xs.push(k);
        xs.push(r.o + r.len);
        const map = beatMap(xs.map((x) => at(out, x) - s0 / SR), xs.map((x) => at(src, x - r.o + r.s)));
        const fr = lastRun && frames ? frames : Math.ceil((s1 - s0) / H) + 1;
        const y = stretch(song, map, fr);
        if (!i) startSrc = y.startSrc;
        if (lastRun) endSrc = y.endSrc;
        for (let k = 0; k < s1 - s0; k++) {
          let g = 1;
          if (i && k < fade) g = k / fade;
          if (!lastRun && k >= s1 - s0 - fade) g = Math.min(g, (s1 - s0 - k) / fade);
          L[s0 + k] += y.L[k] * g;
          R[s0 + k] += y.R[k] * g;
        }
      });
      return { L, R, startSrc, endSrc };
    },
  };
}

function renderBlend(plan, A, B, gA, gB) {
  const n = plan.bars * 4;
  const half = n / 2;
  const tail = plan.jump ? 8 : 4;
  const ba = extend(plan.beatsA, n + tail + 2);
  const bb = extend(plan.beatsB, n + tail + 2);
  const pa = (ba[half] - ba[0]) / half;
  const pb = (bb[half] - bb[0]) / half;
  // Tempo glides from A to B, so each song is untouched while it is alone.
  const [g0, g1] = plan.glide ? [half - 8, half - 0.5] : plan.tease ? [0, half] : [0, n];
  const LEAD = 0.06;
  const out = [LEAD];
  for (let k = 0; k < n + tail + 2; k++) {
    const g = plan.jump ? (k < half ? 0 : 1) : smooth((k + 0.5 - g0) / (g1 - g0));
    out.push(out[k] + (g <= 0 ? ba[k + 1] - ba[k] : pa * (1 - g) + pb * g));
  }
  const stepsB = plan.stepsB.map((x) => [...x]);
  stepsB[stepsB.length - 1][1] += tail;
  const probe = playSteps(B, stepsB, bb, out);
  const frames = Math.ceil((out[n + tail] * SR - probe.tailRun) / H);
  const b = playSteps(B, stepsB, bb, out, frames).render();
  const lastA = plan.stepsA[plan.stepsA.length - 1];
  const a = playSteps(A, [...plan.stepsA, [lastA[0], tail]], ba, out).render(b.L.length);

  const T = (x) => Math.round(at(out, x) * SR);
  const swap = out[half];
  let hint = 0;
  const beatsAt = (t) => {
    while (hint > 0 && out[hint] > t) hint--;
    while (hint < out.length - 2 && out[hint + 1] <= t) hint++;
    return hint + (t - out[hint]) / (out[hint + 1] - out[hint]);
  };
  const ramp = (x, lo, hi) => smooth((x - lo) / (hi - lo));
  const copy = (s) => ({ L: Float32Array.from(s.L), R: Float32Array.from(s.R) });
  const stretched = { a: copy(a), b: copy(b) };

  // Work out which source beat of A is playing at a given output beat.
  const srcBeat = (x) => {
    let o = 0;
    for (const [from, len] of plan.stepsA) {
      if (x < o + len) return at(ba, from + x - o);
      o += len;
    }
    return ba[n];
  };
  const ctx = { a, b, T, half, n, plan, cuts: [], song: A, srcBeat };
  const lead = leads[plan.lead](ctx);
  const from = half - lead.beats;

  const k = plan.clash;
  const thin = lead.thin || 0;
  // Without its bass the old song sounds far quieter, so lift the rest of it to keep it
  // clearly there after the drop; less so when the keys clash.
  const keep = 1.4 - 0.4 * k;
  const gone = { echo: 0.32, wash: 0.28, pad: 0.5 }[plan.exit]; // where the tail takes over, before the end
  applyBands(a, (t) => {
    const x = beatsAt(t);
    const low = 1 - (thin ? ramp(x, half - thin - 0.1, half - thin * 0.45) : ramp(x, half - 0.1, half + 0.2));
    const duck = lead.duck ? 1 - (1 - lead.duck) * ramp(x, from, half) : 1;
    const ride = 1 + (keep - 1) * ramp(x, half - 0.1, half + 0.5);
    let end = 1 - ramp(x, n * (0.8 - 0.1 * k), n * (0.995 - 0.06 * k));
    let top = 1 - ramp(x, n * (0.82 - 0.08 * k), n);
    if (plan.exit === 'echo') end = top = 1 - ramp(x, n - half * gone - 0.06, n - half * gone);
    else if (plan.exit === 'pad') end = top = 1 - ramp(x, half + half * 0.25, n - half * gone);
    else if (plan.exit === 'wash') end = top = 1 - ramp(x, half + half * 0.4, n - half * gone);
    else if (plan.exit === 'sink' || plan.exit === 'chops') end = top = 1 - 0.5 * ramp(x, half, n) - 0.5 * ramp(x, n - 1, n);
    return [low * duck, duck * ride * end, duck * (1 + (keep - 1) * 0.6 * ramp(x, half - 0.1, half + 0.5)) * top];
  }, gA);
  applyBands(b, (t) => {
    const x = beatsAt(t);
    const start = plan.glide ? half - 8 : 0;
    const span = half - start;
    const drop = ramp(x, half - 0.12, half);
    const hush = lead.hush ? 1 - ramp(x, from - 0.1, from + 0.1) : 1;
    if (lead.open && x >= from) return [0.85 + 0.15 * drop, 0.95 + 0.05 * drop, 1];
    const lift = lead.lift ? 1.3 : 1;
    const high = hush * Math.min(1, lift * (plan.tease ? 0.6 : 0.85) * ramp(x, start, start + span * 0.5));
    const mid = hush * Math.min(1, lift * (plan.tease ? 0.45 : 0.75) * (1 - 0.4 * k) * ramp(x, start + span * 0.2, start + span * 0.9));
    return [drop, mid + (1 - mid) * drop, high + (1 - high) * drop];
  }, gB);

  if (!plan.final) exits[plan.exit](ctx);
  const last = plan.final && copy(a);
  const m = mix(a, b);
  if (ctx.layer) ctx.layer(m, gA);

  // Echo and reverb tails. `gate` picks which beats of A feed them.
  const gate = (x0, x1) => (t) => {
    const x = beatsAt(t);
    return ramp(x, x0 - 0.05, x0) * (1 - ramp(x, x1 - 0.05, x1));
  };
  const clean = { L: stretched.a.L.map((v) => v * gA), R: stretched.a.R.map((v) => v * gA) };
  const endT = out[n + tail] - 0.05;
  const echo = (x0, x1, wet, fb, delay = pb * 0.75, stopAt = 0, feed = clean) => {
    const g = gate(x0, x1);
    addEcho(m, feed, (t) => wet * g(t), delay, fb, stopAt ? stopAt - 0.12 : at(out, x1 + (n + tail - x1) * 0.4), stopAt || endT);
  };
  const wash = (x0, x1, wet, secs, feed = clean) => {
    const g = gate(x0, x1);
    const hp = biquad('hp', 300);
    const src = {};
    for (const c of ['L', 'R']) src[c] = filter(feed[c].map((v, i) => v * g(i / SR)), hp);
    const w = reverb(src.L, src.R, secs);
    const f0 = at(out, x1);
    for (const c of ['L', 'R'])
      for (let i = 0; i < m[c].length; i++) m[c][i] += wet * w[c][i] * (1 - smooth((i / SR - f0) / (endT - f0)));
  };
  const dry = plan.exit === 'stop';
  // a clean cut leaves nothing of the old song after the drop, echoes included
  if (ctx.throwAt !== undefined) echo(ctx.throwAt - 0.5, ctx.throwAt, 0.7, 0.55, pa * 0.5, dry && swap);
  if (plan.final) {
    // the last thing heard of the old song, move included, rings on over the new one
    if (plan.exit === 'wash') wash(Math.max(0, from - 1), half, 1.7, 3.6, last);
    else if (!dry) echo(half - Math.max(1, Math.min(2, lead.beats)), half, 1, 0.62, undefined, 0, last);
  } else if (plan.exit === 'echo') {
    const x1 = n - half * gone;
    echo(x1 - 1, x1, 0.6, 0.6);
  } else if (plan.exit === 'wash') wash(half, n - half * gone, 0.75, 3.5);
  else if (plan.exit === 'pad') wash(half - 1, n - half * gone, 0.8, 9);
  else if (plan.exit === 'chops') echo(half, n, 0.12, 0.45);
  else if (plan.exit !== 'sink') echo(n - 3, n, 0.18, 0.42);
  limit(m);
  return {
    ...m,
    aOut: a.startSrc / SR,
    bIn: b.endSrc / SR,
    swapAt: swap,
    leadAt: at(out, from),
    cuts: ctx.cuts,
    stretched,
    outBeats: out,
  };
}

const slice = (song, from, n) => {
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const s = from + i;
    if (s < 0 || s >= song.L.length) continue;
    L[i] = song.L[s];
    R[i] = song.R[s];
  }
  return { L, R };
};

// No beat to work with: ways for one song to melt into the next. a and b come in
// already crossfaded; the clip must still begin as pure A and end as pure B.
const colour = {
  // the old song sinks underwater
  wash(a, b, n, secs) {
    sweep(a, 0, n, 0, (t) => 16000 * Math.pow(400 / 16000, clamp(t / secs, 0, 1)), 0.7, (t) => smooth((t / secs) * 4));
    const w = reverb(a.L, a.R, 3.5);
    for (const c of ['L', 'R']) for (let i = 0; i < n; i++) a[c][i] += 0.6 * w[c][i] * Math.sin((Math.PI * i) / n);
  },
  // the old song drifts off into a big room while the new one opens up out of it
  bloom(a, b, n, secs) {
    const w = reverb(a.L, a.R, 7, 0.45);
    sweep(b, 0, n, 0, (t) => 500 * Math.pow(18000 / 500, smooth(t / secs / 0.8)), 0.6, (t) => 1 - smooth((t / secs - 0.8) / 0.15));
    for (const c of ['L', 'R'])
      for (let i = 0; i < n; i++) {
        const x = i / n;
        a[c][i] = a[c][i] * (1 - 0.75 * smooth(x * 2)) + 0.45 * w[c][i] * smooth(x * 2.5) * (1 - smooth((x - 0.6) / 0.39));
      }
  },
  // the old song's last chord hangs in the air under the new one
  hold(a, b, n) {
    const stop = Math.round(n * 0.45);
    const feed = (x) => x.map((v, i) => v * smooth((i / stop - 0.45) / 0.2) * (1 - smooth((i / stop - 0.85) / 0.15)));
    const hp = biquad('hp', 180);
    const w = reverb(filter(feed(a.L), hp), filter(feed(a.R), hp), 14, 0.5);
    // as loud as the song it came from, a little under
    const rms = (x, i, j) => Math.sqrt(x.slice(i, j).reduce((t, v) => t + v * v, 0) / (j - i));
    const g = Math.min(12, (0.5 * rms(a.L, 0, stop >> 1)) / (rms(w.L, stop, Math.min(n, stop + SR)) || 1));
    for (const c of ['L', 'R'])
      for (let i = 0; i < n; i++) a[c][i] = a[c][i] * (1 - smooth((i / stop - 0.7) / 0.3)) + g * w[c][i] * (1 - smooth((i / n - 0.6) / 0.39));
  },
  // the old song winds down like a tape running out of battery
  drift(a, b, n, secs) {
    const dry = { L: a.L.slice(), R: a.R.slice() };
    let p = 0;
    for (let i = 0; i < n; i++) {
      const x = smooth((i / n - 0.12) / 0.88);
      a.L[i] = i < 2 ? dry.L[i] : read(dry.L, p);
      a.R[i] = i < 2 ? dry.R[i] : read(dry.R, p);
      p += 1 - 0.3 * x;
    }
    sweep(a, 0, n, 0, (t) => 15000 * Math.pow(900 / 15000, clamp(t / secs, 0, 1)), 0.7, (t) => smooth((t / secs) * 4));
    for (const c of ['L', 'R']) for (let i = 0; i < n; i++) a[c][i] *= 1 - smooth((i / n - 0.75) / 0.24);
  },
  // the new song's opening rises up backwards before it arrives
  rise(a, b, n, secs) {
    const m = Math.round(n * 0.55);
    const w = reverb(b.L.slice(n - m), b.R.slice(n - m), 4, 0.3);
    const top = Math.sqrt(w.L.reduce((t, v) => t + v * v, 0) / m) || 1;
    const ref = Math.sqrt(b.L.slice(n - m).reduce((t, v) => t + v * v, 0) / m);
    const g = Math.min(3, (0.8 * ref) / top);
    for (const c of ['L', 'R'])
      for (let i = 0; i < m; i++) b[c][i] += g * w[c][m - 1 - i] * Math.pow(i / m, 2) * Math.min(1, (m - i) / (0.25 * SR));
    sweep(a, 0, n, 0, (t) => 16000 * Math.pow(700 / 16000, clamp(t / secs, 0, 1)), 0.7, (t) => smooth((t / secs) * 4));
  },
};

function renderCrossfade(plan, A, B, gA, gB) {
  const n = Math.round(plan.secs * SR);
  const fromA = Math.max(0, Math.round(plan.endA * SR) - n);
  const fromB = Math.round(plan.startB * SR);
  const a = slice(A, fromA, n);
  const b = slice(B, fromB, n);
  for (const c of ['L', 'R'])
    for (let i = 0; i < n; i++) {
      a[c][i] *= gA * eqOut(i / n);
      b[c][i] *= gB * eqIn(i / n);
    }
  if (plan.wash) colour[plan.lead || 'wash'](a, b, n, plan.secs);
  const m = mix(a, b);
  limit(m);
  return { ...m, aOut: fromA / SR, bIn: (fromB + n) / SR, swapAt: plan.secs / 2, leadAt: 0, cuts: [] };
}

export function renderTransition(plan, A, B, gA, gB) {
  if (plan.type === 'blend') return renderBlend(plan, A, B, gA, gB);
  return renderCrossfade(plan, A, B, gA, gB);
}
