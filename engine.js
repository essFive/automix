// Playback. Everything is scheduled ahead on the audio clock: song A, the
// rendered transition clip, then song B, each starting on the exact sample.
const whole = (s) => Math.round(s * 44100) / 44100;
let keys = 0;
const item = (id, manual = false) => ({ key: ++keys, id, manual });
const shuffled = (list) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

export class Engine {
  constructor({ track, api, audio, onChange, onError }) {
    Object.assign(this, { track, api, audio, onChange, onError });
    this.queue = [];
    this.source = [];
    this.cur = null;
    this.shuffle = false;
    this.loop = 'off';
    this.mode = 'club';
    this.volume = 0.8;
    this.segs = [];
    this.buffers = new Map();
    this.peaks = new Map();
    this.recent = [];
    this.gen = 0;
    this.serial = 0;
    this.mix = null;
  }

  init() {
    if (this.ctx) return;
    this.ctx = new AudioContext({ sampleRate: 44100, latencyHint: 'playback' });
    this.bus = this.ctx.createGain();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.6;
    this.out = this.ctx.createGain();
    this.out.gain.value = this.volume ** 2;
    this.bus.connect(this.analyser);
    this.bus.connect(this.out).connect(this.ctx.destination);
  }

  setVolume(v) {
    this.volume = v;
    if (this.ctx) this.out.gain.setTargetAtTime(v ** 2, this.ctx.currentTime, 0.02);
  }

  ready(id) {
    return this.track(id)?.status === 'ready';
  }

  load(url, id) {
    if (!this.buffers.has(url)) {
      const p = this.audio(url).then((buf) => {
        if (id && !this.peaks.has(id)) this.peaks.set(id, outline(buf));
        return buf;
      });
      p.catch(() => this.buffers.delete(url));
      this.buffers.set(url, p);
    }
    return this.buffers.get(url);
  }

  schedule(kind, it, buf, at, offset, gain, extra = {}) {
    at = whole(at);
    offset = whole(offset);
    const src = this.ctx.createBufferSource();
    const g = this.ctx.createGain();
    g.gain.value = gain;
    src.buffer = buf;
    src.connect(g).connect(this.bus);
    src.start(at, offset);
    const seg = { kind, item: it, at, offset, end: at + buf.duration - offset, src, g, ...extra };
    if (kind === 'song') seg.n = ++this.serial;
    this.segs.push(seg);
    return seg;
  }

  silence() {
    const now = this.ctx?.currentTime ?? 0;
    for (const s of this.segs) {
      s.g.gain.setTargetAtTime(0, now, 0.006);
      try { s.src.stop(now + 0.04); } catch {}
    }
    this.segs = [];
  }

  // ----- queue -----
  playList(ids, startId) {
    const list = ids.filter((id) => this.ready(id));
    if (!list.length) return;
    this.source = list;
    const first = startId ?? (this.shuffle ? list[Math.floor(Math.random() * list.length)] : list[0]);
    if (this.shuffle) {
      this.queue = [first, ...shuffled(list.filter((id) => id !== first))].map((id) => item(id));
      return this.play(this.queue[0]);
    }
    this.queue = list.map((id) => item(id));
    return this.play(this.queue[Math.max(0, list.indexOf(first))]);
  }

  get pos() {
    return this.queue.indexOf(this.cur);
  }

  get upcoming() {
    return this.queue.slice(this.pos + 1);
  }

  following(it, skipOne = false) {
    if (this.loop === 'one' && !skipOne && this.ready(it.id)) return it;
    const i = this.queue.indexOf(it);
    const next = this.queue.slice(i + 1).find((x) => this.ready(x.id));
    if (next) return next;
    if (this.loop !== 'all') return null;
    const again = this.source.filter((id) => this.ready(id));
    if (!again.length) return null;
    let order = this.shuffle ? shuffled(again) : again;
    if (order.length > 1 && order[0] === it.id) order = [...order.slice(1), order[0]];
    const fresh = order.map((id) => item(id));
    this.queue.push(...fresh);
    if (this.queue.length > 400) this.queue.splice(0, Math.max(0, this.queue.indexOf(it) - 50));
    return fresh[0];
  }

  playNext(id) {
    if (!this.cur) return this.playList([id]);
    this.queue.splice(this.pos + 1, 0, item(id, true));
    this.refresh();
  }

  addToQueue(id) {
    if (!this.cur) return this.playList([id]);
    let i = this.pos + 1;
    while (this.queue[i]?.manual) i++;
    this.queue.splice(i, 0, item(id, true));
    this.refresh();
  }

  remove(key) {
    const i = this.queue.findIndex((x) => x.key === key);
    if (i > this.pos) this.queue.splice(i, 1);
    this.refresh();
  }

  move(key, before) {
    const from = this.queue.findIndex((x) => x.key === key);
    if (from <= this.pos || key === before) return;
    const [it] = this.queue.splice(from, 1);
    const to = before == null ? this.queue.length : this.queue.findIndex((x) => x.key === before);
    this.queue.splice(Math.max(this.pos + 1, to), 0, it);
    this.refresh();
  }

  clear() {
    this.queue.splice(this.pos + 1);
    this.refresh();
  }

  setShuffle(on) {
    this.shuffle = on;
    if (this.cur) {
      const rest = this.upcoming;
      const manual = rest.filter((x) => x.manual);
      let auto = rest.filter((x) => !x.manual);
      if (on) auto = shuffled(auto);
      else {
        // back to the original order, continuing from the current song
        const from = this.source.indexOf(this.cur.id);
        const left = new Map();
        for (const x of auto) left.set(x.id, [...(left.get(x.id) || []), x]);
        const order = [...this.source.slice(from + 1), ...this.source.slice(0, from + 1)];
        auto = order.flatMap((id) => left.get(id)?.splice(0, 1) || []).concat([...left.values()].flat());
      }
      this.queue.splice(this.pos + 1, Infinity, ...manual, ...auto);
    }
    this.refresh();
  }

  setLoop(v) {
    this.loop = v;
    this.refresh();
  }

  setMode(v) {
    this.mode = v;
    this.refresh(true);
  }

  // ----- transport -----
  async play(it, offset) {
    this.init();
    const gen = ++this.gen;
    this.silence();
    this.mix = null;
    this.cur = it;
    this.loading = true;
    this.ended = false;
    this.onChange();
    const t = this.track(it.id);
    if (!t || t.status !== 'ready') {
      this.loading = false;
      const next = this.following(it, true);
      if (next && next !== it) return this.play(next);
      return this.finish();
    }
    try {
      await this.ctx.resume();
      const buf = await this.load(`/audio/${t.id}`, t.id);
      if (gen !== this.gen) return;
      const from = Math.min(offset ?? t.start ?? 0, buf.duration - 0.1);
      this.schedule('song', it, buf, this.ctx.currentTime + 0.05, Math.max(0, from), t.gain ?? 1);
    } catch (e) {
      if (gen !== this.gen) return;
      this.onError(e.message);
    }
    this.loading = false;
    this.onChange();
    this.prepare();
  }

  // Where the song in this segment is right now, in seconds.
  heard(seg) {
    return seg.offset + Math.max(0, this.ctx.currentTime - seg.at);
  }

  // Get a transition out of `seg` ready to play, at a point that is still to come.
  async build(seg, next, seed) {
    const [a, b] = [seg.item.id, next.id];
    const ask = (after) => this.api(`/api/transition?a=${a}&b=${b}&mode=${this.mode}&seed=${seed}&avoid=${this.recent.slice(-4).join(',')}${after ? `&after=${after}` : ''}`);
    const buf = this.load(`/audio/${b}`, b);
    buf.catch(() => {});
    let tr;
    let clip;
    for (const spare of [0, 6, 14]) {
      tr = await ask(spare && Math.ceil(this.heard(seg) + spare));
      clip = tr.clip ? await this.load(`/clip/${tr.clip}`) : null;
      if (!clip || tr.aOut > this.heard(seg) + 0.3) break;
      clip = null; // that moment has passed: look for a later one
    }
    return { tr, clip, buf: await buf };
  }

  place(cur, next, { tr, clip, buf }) {
    const B = this.track(next.id);
    if (clip) {
      const at = whole(cur.at + tr.aOut - cur.offset);
      cur.src.stop(at);
      cur.end = at;
      const c = this.schedule('clip', cur.item, clip, at, 0, 1, { tr, from: cur });
      c.to = this.schedule('song', next, buf, at + clip.duration, tr.bIn, B.gain ?? 1);
      this.mix = { seg: cur, to: next, from: tr.aOut, tr, label: tr.label, detail: tr.detail };
    } else {
      // gapless, or too little of the song left: play to the end, then start
      const gap = tr.type === 'gap';
      this.schedule('song', next, buf, Math.max(cur.end, this.ctx.currentTime + 0.05), gap ? 0 : B.start ?? 0, B.gain ?? 1);
      this.mix = { seg: cur, to: next, label: gap ? tr.label : 'Straight in', detail: gap ? tr.detail : 'Too close to the end to mix' };
    }
    const keep = new Set([`/audio/${cur.item.id}`, `/audio/${next.id}`, `/clip/${tr.clip}`]);
    for (const url of this.buffers.keys()) if (!keep.has(url)) this.buffers.delete(url);
  }

  // Line up the way out of the song that is scheduled last.
  async prepare() {
    const gen = this.gen;
    const cur = this.segs[this.segs.length - 1];
    if (!cur || cur.kind !== 'song') return;
    cur.prepared = true;
    const next = this.following(cur.item);
    this.mix = next ? { seg: cur, to: next, busy: true } : null;
    this.onChange();
    if (!next) return;
    try {
      const made = await this.build(cur, next, Math.floor(Math.random() * 1e6));
      if (gen !== this.gen) return;
      this.place(cur, next, made);
    } catch (e) {
      if (gen !== this.gen) return;
      this.mix = { seg: cur, to: next, label: 'No transition', detail: 'Could not prepare one' };
      this.onError(e.message);
    }
    this.onChange();
  }

  // Trade the coming mix for another one. The old one stays lined up until the new
  // one is ready, and simply plays if its moment comes first.
  async swapMix() {
    const old = this.mix;
    if (!old || old.busy) return;
    const gen = this.gen;
    const turn = (this.turn = (this.turn || 0) + 1);
    const current = () => gen === this.gen && turn === this.turn && this.mix === old;
    old.rolling = true;
    this.onChange();
    let made;
    try {
      made = await this.build(old.seg, old.to, Math.floor(Math.random() * 1e6));
    } catch (e) {
      if (current()) this.onError(e.message);
    }
    if (!current()) return;
    old.rolling = false;
    const nothing = made && !made.clip && (made.tr.type !== 'gap' || made.tr.label === 'Straight in');
    if (made && !(old.tr && nothing) && this.unschedule()) this.place(old.seg, old.to, made);
    this.onChange();
  }

  // Take back the scheduled transition without touching the song that's playing.
  unschedule() {
    const now = this.ctx?.currentTime ?? 0;
    const i = this.segs.findIndex((s) => now < s.end);
    const cur = this.segs[i];
    if (!cur || cur.kind !== 'song') return false;
    if (this.segs[i + 1] && this.segs[i + 1].at < now + 0.15) return false;
    this.gen++;
    for (const s of this.segs.slice(i + 1)) {
      s.g.disconnect();
      try { s.src.stop(); } catch {}
    }
    this.segs = [cur];
    cur.end = cur.at + cur.src.buffer.duration - cur.offset;
    cur.src.stop(cur.end + 1);
    this.mix = null;
    return true;
  }

  // The queue or settings changed: re-plan only if what comes next is different.
  refresh(force = false) {
    const seg = this.segs.find((s) => this.ctx.currentTime < s.end);
    if (seg?.kind === 'song' && seg.prepared) {
      const want = this.following(seg.item);
      if ((this.mix?.to ?? null) !== want) {
        if (this.unschedule()) this.prepare();
      } else if (force && this.mix?.busy) {
        this.gen++;
        this.prepare();
      } else if (force) this.swapMix();
    }
    this.onChange();
  }

  reroll() {
    if (!this.mix?.tr || this.mix.rolling) return;
    this.recent.push(this.mix.tr.lead, this.mix.tr.exit);
    this.swapMix();
  }

  hearMix() {
    if (this.mix?.from == null) return;
    this.jump(Math.max(0, this.mix.from - 7));
  }

  // Seek, keeping the mix that is already lined up when it still fits.
  jump(t) {
    const m = this.mix;
    const seg = this.segs.find((s) => this.ctx.currentTime < s.end);
    if (!m?.tr || !seg || seg.kind !== 'song' || seg !== m.seg || t > m.from - 0.2) return this.play(this.cur, t);
    const [clipSeg, toSeg] = this.segs.slice(this.segs.indexOf(seg) + 1);
    const [buf, clip, buf2] = [seg.src.buffer, clipSeg.src.buffer, toSeg.src.buffer];
    const [g, g2] = [seg.g.gain.value, toSeg.g.gain.value];
    this.gen++;
    this.silence();
    const now = whole(this.ctx.currentTime + 0.04);
    const s = this.schedule('song', seg.item, buf, now, t, g);
    s.n = seg.n;
    s.prepared = true;
    const at = whole(now + m.from - s.offset);
    s.src.stop(at);
    s.end = at;
    const c = this.schedule('clip', seg.item, clip, at, 0, 1, { tr: m.tr, from: s });
    c.to = this.schedule('song', m.to, buf2, at + clip.duration, m.tr.bIn, g2);
    this.mix = { ...m, seg: s, rolling: false };
    if (this.ctx.state !== 'running') this.ctx.resume().then(() => this.onChange());
    this.onChange();
  }

  position() {
    if (!this.ctx) return null;
    const out = this.ctx.currentTime - (this.ctx.outputLatency || 0);
    const s = this.segs.find((x) => out < x.end) || this.segs[this.segs.length - 1];
    if (!s) return null;
    const t = Math.max(0, out - s.at) + s.offset;
    if (s.kind === 'song') return { item: s.item, t, seg: s, ended: out >= s.end };
    const swapped = t >= s.tr.swapAt;
    return {
      item: swapped ? s.to.item : s.item,
      t: swapped ? Math.max(0, s.tr.bIn - (s.tr.length - t)) : s.tr.aOut + t,
      seg: s,
      clip: s.tr,
      clipT: t,
      swapped,
    };
  }

  tick() {
    const p = this.position();
    if (!p || this.loading) return p;
    const now = this.ctx.currentTime;
    while (this.segs.length > 1 && this.segs[0].end < now - 0.5) this.segs.shift();
    // a mix that has started is history: stop offering it as the next one
    if (this.mix?.seg && !this.segs.includes(this.mix.seg)) this.mix = null;
    if (p.item !== this.cur) {
      if (!this.queue.includes(p.item)) this.queue.splice(this.pos + 1, 0, p.item);
      this.cur = p.item;
      if (p.clip) this.recent.push(p.clip.lead, p.clip.exit);
      this.onChange();
    }
    const last = this.segs[this.segs.length - 1];
    if (last === this.segs[0] && last.kind === 'song' && !last.prepared) this.prepare();
    if (p.ended && this.segs.length === 1 && !this.mix?.busy) {
      const next = this.following(last.item);
      if (next) this.play(next);
      else this.finish();
    }
    return p;
  }

  finish() {
    this.silence();
    this.gen++;
    this.ended = true;
    this.mix = null;
    this.ctx.suspend().then(() => this.onChange());
    this.onChange();
  }

  get playing() {
    return !!this.ctx && !this.ended && this.ctx.state === 'running' && (this.segs.length > 0 || !!this.loading);
  }

  async toggle() {
    if (!this.cur || !this.ctx) return;
    if (this.ended || (!this.segs.length && !this.loading)) return this.play(this.following(this.cur, true) || this.queue[0]);
    await (this.ctx.state === 'running' ? this.ctx.suspend() : this.ctx.resume());
    this.onChange();
  }

  skip() {
    const next = this.cur && this.following(this.cur, true);
    if (next) this.play(next);
  }

  back() {
    if (!this.cur) return;
    const p = this.position();
    const prev = this.queue[this.pos - 1];
    this.play(p && p.t < 4 && prev ? prev : this.cur);
  }
}

// Loudness outline for the seek bar.
function outline(buf, n = 480) {
  const x = buf.getChannelData(0);
  const out = new Float32Array(n);
  const size = x.length / n;
  let top = 1e-6;
  for (let i = 0; i < n; i++) {
    let s = 0;
    let c = 0;
    for (let k = Math.floor(i * size); k < (i + 1) * size && k < x.length; k += 23) (s += x[k] * x[k]), c++;
    out[i] = Math.sqrt(s / Math.max(1, c));
    top = Math.max(top, out[i]);
  }
  for (let i = 0; i < n; i++) out[i] = Math.pow(out[i] / top, 1.3);
  return out;
}
