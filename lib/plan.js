// Decides which kind of transition suits two songs, and where it should happen.
import { clamp } from './dsp.js';

export const PLAN_VERSION = 12;
const MAX_STRETCH = 0.12;
const MAX_GLIDE = 0.36;

// A wrong beat-match sounds worse than a plain fade, so be strict with loose timing.
// A steady grid that holds through the song is proof enough, even when busy hi-hats
// make single beats hard to hear; music without drums never counts.
export const hasDrums = (t) => t.bpm > 0 && (t.busy ?? 9) > 1.5;
const hasBeat = (t) => t.bars.length >= (t.part ? 6 : 12) && hasDrums(t) && (t.steady || (t.pulse >= 0.5 && t.clarity >= 2));

// After a beat switch, the way out of a song (or into it) runs on that part's own grid.
const ending = (t) => (t.tail ? { ...t, ...t.tail, part: true } : t);
const opening = (t) => (t.head ? { ...t, ...t.head, part: true } : t);

// View a song at double or half its detected tempo, so 70 can mix with 140.
function view(t, mult) {
  if (mult === 1) return { bpm: t.bpm, beats: t.beats, bars: t.bars, phrase: t.phrase };
  if (mult === 0.5) {
    // every other beat: two old bars become one
    const off = t.downbeat % 2;
    const beats = t.beats.filter((_, i) => i % 2 === off);
    const bars = [];
    for (let i = t.phrase % 2; i + 1 < t.bars.length; i += 2) {
      const [x, y] = [t.bars[i], t.bars[i + 1]];
      bars.push({ beat: (x.beat - off) / 2, db: (x.db + y.db) / 2, lead: (x.lead + y.lead) / 2, nov: x.nov });
    }
    return { bpm: t.bpm / 2, beats, bars, phrase: 0 };
  }
  const beats = [];
  t.beats.forEach((b, i) => {
    beats.push(b);
    if (i + 1 < t.beats.length) beats.push((b + t.beats[i + 1]) / 2);
  });
  const bars = [];
  t.bars.forEach((b) => {
    bars.push({ ...b, beat: b.beat * 2 }, { ...b, beat: b.beat * 2 + 4, nov: 0 });
  });
  return { bpm: t.bpm * 2, beats, bars, phrase: (t.phrase * 2) % 4 };
}

// 0 = keys agree, 1 = keys clash
export function keyClash(a, b) {
  const d = Math.abs(a.fifth - b.fifth);
  const steps = Math.min(d, 12 - d);
  const sure = clamp((Math.min(a.confidence ?? 1, b.confidence ?? 1) - 0.4) / 0.35, 0, 1);
  return sure * (steps <= 1 ? 0 : steps === 2 ? 0.5 : 1);
}

// How far below the song's normal level a stretch of bars sits (0 = fine).
const quiet = (bars, from, to) => {
  let q = 0;
  let n = 0;
  for (let k = Math.max(0, from); k < to && k < bars.length; k++, n++) q += clamp(-bars[k].db - 3.5, 0, 20);
  return n ? q / n : 20;
};
// 1 = the new song arrives at full force, -1 = it opens softly. Counts how the song
// itself begins, how it sounds as it is brought in, and how it sounds once it takes over.
const impact = (v, start, first, drop) => {
  const under = (from, n) => {
    const x = v.bars.slice(from, from + n);
    return x.reduce((t, b) => t + clamp(-b.db - 1, 0, 14), 0) / Math.max(1, x.length);
  };
  const open = Math.max(0, v.bars.findIndex((b) => v.beats[b.beat] >= start - 0.3));
  return 1 - 2 * clamp((0.35 * under(open, 8) + 0.25 * under(first, 4) + 0.4 * under(drop, 4)) / 6, 0, 1);
};
const rel = (bar) => clamp((bar.db + 24) / 22, 0, 1); // 0 near-silent .. 1 full energy

// The same pair and seed always give the same mix; a new seed rolls another one.
function dice(A, B, seed) {
  let x = (Math.round(A.duration * 1000) * 31 + Math.round(B.duration * 1000) + seed * 2654435761) >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

// What the old song does on its way into the drop, and on its way out after it.
// Numbers are how often each style (smooth, club, wild, slow, chill) picks the move. Mood runs from
// -1 (gentle, for a song that opens quietly) to 1 (punchy, for one that comes in loud).
// `cut` moves end the old song for good: after the drop only an echo or reverb of it
// may ring on. After the others it keeps playing under the new song for a while.
export const LEADS = {
  none: { name: 'Bass swap', w: [3, 1, 0, 2.5, 1.5], mood: -1 },
  thin: { name: 'Breakdown', w: [1.2, 0.3, 0, 2.5, 3], mood: -0.8 },
  under: { name: 'Underwater', w: [2.5, 1.5, 1, 2, 2], mood: -1 },
  swell: { name: 'Reverse swell', w: [2.5, 2, 1.5, 2, 1.5], mood: -0.6 },
  stutter: { name: 'Stutter', w: [1.5, 2.5, 2, 0.4, 0], mood: 0.3 },
  triplet: { name: 'Triplet roll', w: [0.4, 1.5, 2, 0, 0], mood: 0.5 },
  reverse: { name: 'Reverse', w: [0.6, 1.5, 2, 0.5, 0], mood: -0.2 },
  blackout: { name: 'Blackout', w: [0.4, 1.5, 2, 0, 0], mood: 0.5, cut: true },
  tape: { name: 'Tape stop', w: [0.3, 2, 3, 0.6, 0], mood: 0.5, cut: true },
  gate: { name: 'Gate chop', w: [0.3, 2, 2.5, 0, 0], mood: 0.6 },
  climb: { name: 'Pitch climb', w: [0, 1.5, 3, 0, 0], mood: 0.8 },
  dive: { name: 'Pitch dive', w: [0, 1.2, 2.5, 0, 0], mood: 0.3, cut: true },
  spin: { name: 'Backspin', w: [0, 1.5, 3, 0, 0], mood: 0.6, cut: true },
  scratch: { name: 'Scratch', w: [0, 1.5, 3, 0, 0], mood: 0.6, cut: true },
  trade: { name: 'Trade-off', w: [0, 2, 3, 0.3, 0], mood: 0.5, matched: true },
};
export const EXITS = {
  fade: { name: 'Long blend', w: [4, 1.2, 0.3, 3, 2.5], mood: -1 },
  haze: { name: 'Lo-fi', w: [0.8, 0.3, 0.2, 2, 2], mood: -0.8 },
  pad: { name: 'Held chord', w: [0.6, 0.2, 0.1, 1.5, 2.5], mood: -0.9 },
  wash: { name: 'Reverb wash', w: [2.5, 1.5, 1.5, 2, 2], mood: -0.8, tail: true },
  echo: { name: 'Echo out', w: [2, 1.5, 1.5, 1.5, 0.5], mood: -0.4, tail: true },
  orbit: { name: 'Orbit', w: [0.5, 1.5, 2, 0.5, 0.3], mood: -0.2 },
  jet: { name: 'Jet sweep', w: [0.4, 1.3, 1.6, 0, 0], mood: 0.5 },
  radio: { name: 'Radio', w: [0.3, 1.3, 1.6, 0.3, 0], mood: 0 },
  chops: { name: 'Chop ride', w: [0, 1.5, 2.2, 0, 0], mood: 0.7 },
  stop: { name: 'Clean cut', w: [0.6, 1.1, 1.3, 0, 0], mood: 0.3, tail: true, dry: true },
  sink: { name: 'Slow-down', w: [0.3, 1.2, 1.8, 0.4, 0.2], mood: 0.4 },
};
// For songs without a beat to match, or tempos too far apart to blend gently.
export const DISSOLVES = {
  wash: { name: 'Dissolve', w: [2, 2, 2, 1.5, 1.5] },
  bloom: { name: 'Reverb bloom', w: [1.5, 1, 1, 2, 2.5] },
  hold: { name: 'Held chord', w: [1, 0.7, 0.5, 2, 2.5] },
  drift: { name: 'Tape drift', w: [0.6, 1, 1.5, 1.2, 1] },
  rise: { name: 'Reverse swell', w: [1, 1, 1.5, 1.2, 1] },
};
export const STYLES = ['smooth', 'club', 'wild', 'slow', 'chill'];
const SLOW = 3;
const CHILL = 4;

// Slow songs tend to be scanned at twice the tempo people nod along to. Counting them
// at the slower one makes phrases and moves last as long as they should.
const relaxed = (t) => {
  if (t.bpm <= 105 || t.bars.length < 12) return t;
  const v = view(t, 0.5);
  return { ...t, ...v, downbeat: v.bars[0]?.beat % 4 || 0 };
};

// Auto: only leave the usual style when a song clearly has little or no drumming. Tempo
// can't tell, since the same number fits a slow song and a fast one felt in half time.
export function styleFor(A, B, mode) {
  if (mode !== 'auto') return mode;
  if (!hasDrums(A) || !hasDrums(B)) return 'chill';
  const calm = (t) => t.busy < 3.35 || (t.bpm < 90 && t.busy < 4.6);
  return calm(A) || calm(B) ? 'slow' : 'club';
}

function pick(table, style, rnd, avoid, punch, ok) {
  const pull = style >= SLOW ? 0.6 : 1.5; // the slow styles are gentle to begin with
  const opts = Object.entries(table)
    .filter(([, m]) => ok(m))
    .map(([id, m]) => [id, m.w[style] * Math.exp(pull * (m.mood || 0) * punch) * (avoid.includes(id) ? 0.05 : 1)]);
  let r = rnd() * opts.reduce((t, o) => t + o[1], 0);
  for (const [id, w] of opts) if ((r -= w) <= 0 && w > 0) return id;
  return opts[0][0];
}

// Step lists: [source beat, length in beats], played back to back.
// Repeating a source beat makes a loop; a source of null is silence.
function stepsA({ half, total, loop, glide, jump, final }) {
  const rest = total - half;
  if (jump) return [[0, half], [null, rest]];
  // While the tempo moves, hold one bar so the shift feels deliberate.
  const st = glide ? [[0, half - 4], [half - 8, 2], [half - 8, 2]] : [[0, half]];
  if (final) return [...st, [null, rest]];
  if (!loop) return [[0, total]];
  // Keep the last strong phrase going under the new song, getting shorter.
  let left = rest;
  let size = rest >= 32 ? 8 : 4;
  while (left > 0) {
    if (left <= 4) size = left > 2 ? 2 : 1;
    else if (left <= rest / 2) size = Math.min(size, 4);
    st.push([half - (size === 8 ? 8 : 4), size]);
    left -= size;
  }
  return st;
}

function findBlend(songA, songB, { style, seed, avoid, after }) {
  const slow = style >= SLOW;
  const [A, B] = [ending(songA), opening(songB)].map((t) => (slow ? relaxed(t) : t));
  let match = null;
  for (const mult of [1, 0.5, 2]) {
    const st = Math.abs(Math.log2((B.bpm * mult) / A.bpm));
    if (!match || st < match.st - 0.02) match = { mult, st };
  }
  const stretch = Math.pow(2, match.st) - 1;
  const rnd = dice(A, B, seed);
  // Far-apart tempos cut straight across on the drop. Medium gaps either do the
  // same or slide the tempo inside a loop.
  // The slow styles never do either: beyond a small nudge they dissolve instead.
  if (slow && stretch > (style === CHILL ? 0.06 : 0.125)) return null;
  const jump = stretch > MAX_GLIDE || (stretch > MAX_STRETCH && rnd() < [0.15, 0.35, 0.5, 0, 0][style]);
  const glide = !jump && stretch > MAX_STRETCH;
  const [aim, most] = slow ? [26, 50] : [21, 42]; // seconds
  const a = view(A, 1);
  const b = view(B, match.mult);
  const clash = keyClash(A.key, B.key);
  const barA = 240 / a.bpm;
  const barB = 240 / b.bpm;
  const aFrom = Math.max(A.start + (A.end - A.start) * 0.55, A.end - 80, after, A.tail ? A.from : 0);
  const bTo = Math.min(B.start + (B.end - B.start) * 0.4, B.start + 60, B.head ? B.to : Infinity);

  // Seconds of audible music dropped after each A bar / before each B bar
  const lostA = new Array(a.bars.length + 1).fill(0);
  for (let i = a.bars.length - 1; i >= 0; i--) lostA[i] = lostA[i + 1] + rel(a.bars[i]) * barA;
  const lostB = [0];
  b.bars.forEach((x, i) => lostB.push(lostB[i] + (0.25 + 0.75 * clamp((x.db + 13) / 11, 0, 1)) * barB));
  const energy = (v, from, to) => {
    let e = 0;
    for (let k = from; k < to; k++) e += rel(v.bars[k]) / (to - from);
    return e;
  };
  const lift = (x) => (x > 0 && b.bars[x] ? b.bars[x].nov * clamp(0.5 + (b.bars[x].db - b.bars[x - 1].db) / 8, 0, 1) : 0);

  let best = null;
  for (const len of jump ? [4, 8] : [16, 8, 4]) {
    if (glide && len === 4) continue;
    if ((len * (barA + barB)) / 2 > most) continue;
    const h = len / 2;
    const base =
      0.07 * Math.abs((len * (barA + barB)) / 2 - aim) + (len === 4 ? 0.5 : 0) + 0.8 * (rnd() - 0.5) +
      (jump ? 0 : clash * { 16: 0.7, 8: 0.3, 4: 0 }[len] + (stretch / MAX_STRETCH) * { 16: 0.2, 8: 0.1, 4: 0 }[len]);
    const fixed = glide || jump;
    for (const loop of fixed ? [true] : slow ? [false] : [false, true]) {
      const loopCost = fixed ? 0 : loop ? 0.5 * rnd() : 0.35 * rnd();
      for (let j = 0; j + h < a.bars.length; j++) {
        const need = loop ? h : len;
        const t0 = a.beats[a.bars[j].beat];
        if (t0 < aFrom || j + need > a.bars.length || a.beats[a.bars[j].beat + need * 4] === undefined) continue;
        const la = lostA[j + need];
        let ca = base + loopCost + 0.07 * la + (la > 20 ? 0.25 * (la - 20) : 0);
        ca -= 0.9 * Math.max(a.bars[j + h].nov, 0.8 * a.bars[j].nov, 0.8 * (a.bars[j + len]?.nov ?? 0.6));
        if (j % 4 === a.phrase) ca -= 0.45;
        ca += 1.6 * Math.max(0, 0.65 - energy(a, j, j + h)) + 0.13 * quiet(a.bars, j, j + h);
        // a loop needs something worth repeating
        if (loop) ca += 2 * Math.max(0, 0.75 - rel(a.bars[j + h - (glide ? 2 : 1)]));

        for (const tease of fixed ? [true] : slow ? [false] : [false, true]) {
          const teaseCost = fixed ? 0 : tease ? 0.25 : 0;
          for (let i = 0; i + len < b.bars.length; i++) {
            const s0 = b.beats[b.bars[i].beat];
            if (b.beats[b.bars[i + (tease ? h : len)].beat] > bTo && i > 0) break;
            if (s0 < B.start - barB * 0.6) continue;
            const lb = lostB[i];
            let c = ca + teaseCost + 0.08 * lb + (lb > 16 ? 0.3 * (lb - 16) : 0) + 0.25 * Math.max(0, s0 - B.start - 14);
            // land on a moment where the new song opens up
            const opens = tease ? Math.max(lift(i), lb < barB ? 0.6 : 0) : Math.max(lift(i + h), lift(i + len));
            c -= 1.1 * opens;
            if (i % 4 === b.phrase) c -= 0.45;
            let vox = 0;
            for (let k = 0; k < len; k++) {
              const w = (k + 0.5) / len;
              const va = loop && k >= h ? 0.6 * a.bars[j + h - 1].lead : a.bars[j + k].lead;
              const vb = tease ? (k < h ? 0.4 * b.bars[i].lead : b.bars[i + k - h].lead) : b.bars[i + k].lead;
              // the old song stays up well past the middle
              vox += (va * Math.min(1, 1.5 * (1 - w)) * vb * w * 3.4) / len;
            }
            c += (jump ? 0 : 1.1 * vox) + 1.8 * Math.max(0, 0.6 - (tease ? energy(b, i, i + h) : energy(b, i + h, i + len)));
            const d = tease ? i : i + h; // the bar the new song drops on
            c += 0.2 * quiet(b.bars, d, d + 2) + 0.12 * quiet(b.bars, d, d + h);
            if (!best || c < best.cost) best = { cost: c, len, i, j, loop, tease };
          }
        }
      }
    }
  }
  if (!best) return null;
  const { len, loop, tease } = best;
  const total = len * 4;
  const half = total / 2;
  const cut = (v, k) => v.beats.slice(k, k + total + 9);
  const matched = !jump && !glide;
  // Loud or quiet: how the new song sounds at first, and right after it takes over.
  const punch = impact(b, B.start, best.i, tease ? best.i : best.i + len / 2);
  const lead = pick(LEADS, style, rnd, avoid, punch, (m) => (!m.matched || matched) && !(jump && m === LEADS.none));
  const exit = pick(EXITS, style, rnd, avoid, punch, (m) => (LEADS[lead].cut ? m.tail : !m.dry && (!jump || m.tail)));
  const final = jump || !!LEADS[lead].cut;
  const sB = [];
  if (jump) sB.push([null, half], [0, half]);
  else if (tease) {
    const size = half >= 32 ? 8 : 4;
    for (let k = 0; k < half; k += size) sB.push([0, size]);
    sB.push([0, half]);
  } else sB.push([0, total]);
  return {
    type: 'blend',
    bars: len,
    lead,
    exit,
    variant: Math.floor(rnd() * 1000),
    stepsA: stepsA({ half, total, loop, glide, jump, final }),
    stepsB: sB,
    beatsA: cut(a, a.bars[best.j].beat),
    beatsB: cut(b, b.bars[best.i].beat),
    tease,
    loop,
    glide,
    jump,
    final,
    clash,
    // over a soft opening, let the old song carry on more
    carry: clamp(quiet(b.bars, best.i + (tease ? 0 : len / 2), best.i + (tease ? len / 2 : len)) / 6, 0, 1),
    punch,
    label: `${LEADS[lead].name} → ${loop && exit === 'fade' && !final ? 'Loop' : EXITS[exit].name}`,
    detail: `${Math.round(a.bpm)} → ${Math.round(slow ? b.bpm : B.bpm)} BPM`,
  };
}

function crossfade(A, B, secs, label, wash = false) {
  const room = Math.min(A.end - A.start, B.end - B.start) * 0.3;
  return { type: 'crossfade', wash, secs: clamp(secs, 0.05, Math.max(0.05, room)), endA: A.end, startB: B.start, label };
}

export const dissolve = (A, B, after = 0) => ({ ...crossfade(A, B, Math.min(9, A.end - after - 0.5), 'Dissolve', true), lead: 'wash' });

// A dissolve in one of several colours, longer the calmer the style.
function gentle(A, B, { style, seed, avoid, after }) {
  const rnd = dice(A, B, seed + 7);
  const kind = pick(DISSOLVES, style, rnd, avoid, 0, () => true);
  const secs = [10, 9, 9, 12, 15][style] + 3 * rnd();
  // Many songs fade out by themselves. Leave while there is still something to blend.
  let last = A.bars.length - 1;
  while (last > 0 && A.bars[last].db < -9) last--;
  const alive = A.bars.length ? A.beats[Math.min(A.bars[last].beat + 4, A.beats.length - 1)] : A.end;
  const end = clamp(alive + secs * 0.35, Math.max(A.end - 30, after + Math.min(secs, A.end - after - 0.5) + 0.5), A.end);
  return { ...crossfade(A, B, Math.min(secs, end - after - 0.5), DISSOLVES[kind].name, true), endA: end, lead: kind, detail: '' };
}

export function planTransition(A, B, { mode: asked = 'club', secs = 6, sameAlbumRun = false, seed = 0, avoid = [], after = 0 } = {}) {
  const mode = styleFor(A, B, asked);
  if (mode === 'off') return { type: 'gap', label: 'No transition', detail: '' };
  const left = A.end - after;
  if (after && left < 2) return { type: 'gap', label: 'Straight in', detail: 'Too close to the end to mix' };
  if (mode === 'crossfade') return crossfade(A, B, Math.min(secs, left - 0.5), 'Crossfade');
  if (sameAlbumRun) return { type: 'gap', label: 'Gapless', detail: 'Album order' };
  const style = Math.max(0, STYLES.indexOf(mode));
  if (hasBeat(ending(A)) && hasBeat(opening(B))) {
    const p = findBlend(A, B, { style, seed, avoid, after });
    if (p) return p;
  }
  return gentle(A, B, { style, seed, avoid, after });
}
