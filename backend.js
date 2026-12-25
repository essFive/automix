// The website's stand-in for the desktop app's server. Songs live in this browser's own
// storage (IndexedDB) and are scanned and mixed on this device. Nothing is uploaded.
import { ANALYSIS_VERSION, parseKey } from './lib/analyze.js';
import { DISSOLVES, EXITS, LEADS, STYLES, dissolve, hasDrums, planTransition } from './lib/plan.js';
import { readTags } from './tags.js';

const SR = 44100;
const MAX_SECS = 20 * 60;
const TYPES = /\.(mp3|m4a|aac|flac|wav|ogg|oga|opus|webm|wma|aif|aiff|mp4)$/i;
const small = matchMedia('(pointer: coarse)').matches; // phones have less memory to spare
const uid = (n) => crypto.randomUUID().slice(0, n);

// ---------- storage ----------
const done = (r) => new Promise((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
const opening = new Promise((ok, no) => {
  const r = indexedDB.open('automix', 1);
  r.onupgradeneeded = () => ['tracks', 'files', 'art', 'meta'].forEach((s) => r.result.createObjectStore(s));
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(new Error('This browser is not letting AutoMix save songs. Private windows often block it.'));
});
opening.catch(() => {});
async function write(stores, fn) {
  const tx = (await opening).transaction(stores, 'readwrite');
  const end = new Promise((ok, no) => {
    tx.oncomplete = ok;
    tx.onabort = tx.onerror = () => no(tx.error?.name === 'QuotaExceededError' ? new Error('This browser has no space left for more songs') : tx.error || new Error('Could not save'));
  });
  fn((s) => tx.objectStore(s));
  return end;
}
const readAll = async (s) => {
  const o = (await opening).transaction(s).objectStore(s);
  const [k, v] = await Promise.all([done(o.getAllKeys()), done(o.getAll())]);
  return k.map((id, i) => [id, v[i]]);
};
const fileOf = async (id) => done((await opening).transaction('files').objectStore('files').get(id));

// ---------- library ----------
const lib = { tracks: {}, playlists: [] };
const covers = new Map(); // name -> object URL
const imports = new Map();
const updating = new Set();
let show = () => {};
let warn = console.error;
const other = 'BroadcastChannel' in self ? new BroadcastChannel('automix') : null;

function keyOf(t) {
  return t.manual?.key ? parseKey(t.manual.key) : t.analysis?.key;
}
function ends(a) {
  if (!a?.head && !a?.tail) return undefined;
  const [x, y] = [a.head ?? a, a.tail ?? a].map((g) => Math.round(g.bpm));
  return Math.abs(x - y) > 1 ? [x, y] : undefined;
}
const publicTrack = (t) => ({
  id: t.id, title: t.title, artist: t.artist, album: t.album, art: covers.get(t.art) || null, status: t.status, error: t.error, added: t.added,
  duration: t.analysis?.duration ?? t.duration, gain: t.analysis?.gain, start: t.analysis?.start,
  liked: !!t.liked, edited: !!t.orig || !!t.manual, manual: t.manual,
  bpm: t.manual?.bpm ?? (t.analysis && hasDrums(t.analysis) ? Math.round(t.analysis.bpm) : null),
  tempos: t.manual?.bpm ? undefined : ends(t.analysis),
  roughly: !t.manual?.bpm && !t.analysis?.steady,
  key: keyOf(t)?.name, busy: updating.has(t.id),
});
let pushTimer;
function push() {
  pushTimer ||= setTimeout(() => {
    pushTimer = null;
    show({
      tracks: Object.values(lib.tracks).map(publicTrack),
      playlists: lib.playlists.map((p) => ({ id: p.id, name: p.name, tracks: p.tracks })),
      importing: [...imports.values()],
    });
  }, 60);
}
// Save these songs and the playlists, then redraw. Other open tabs catch up too.
function changed(...tracks) {
  push();
  write(['tracks', 'meta'], (s) => {
    for (const t of tracks) if (lib.tracks[t.id]) s('tracks').put(t, t.id);
    s('meta').put(lib.playlists, 'playlists');
  }).then(() => other?.postMessage(1), (e) => warn(e.message));
}
async function readLibrary() {
  const [tracks, art, meta] = await Promise.all(['tracks', 'art', 'meta'].map(readAll));
  for (const [name, blob] of art) if (!covers.has(name)) covers.set(name, URL.createObjectURL(blob));
  const seen = new Set(tracks.map(([id]) => id));
  for (const id of Object.keys(lib.tracks)) if (!seen.has(id)) delete lib.tracks[id];
  for (const [id, t] of tracks) {
    const mine = lib.tracks[id];
    if (!mine) lib.tracks[id] = t;
    else if (!busy.has(id)) {
      for (const k of Object.keys(mine)) delete mine[k];
      Object.assign(mine, t);
    }
  }
  lib.playlists = Object.fromEntries(meta).playlists || [];
}
let reloadTimer;
if (other) other.onmessage = () => {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => readLibrary().then(push, () => {}), 200);
};

export async function listen(fn, onWarn) {
  show = fn;
  warn = onWarn;
  try {
    await readLibrary();
  } catch (e) {
    warn(e.message);
  }
  push();
  for (const t of Object.values(lib.tracks)) if (t.status !== 'error' && t.analysis?.version !== ANALYSIS_VERSION) queueAnalysis(t);
}

// ---------- audio ----------
async function decode(blob) {
  const buf = await new OfflineAudioContext(2, 1, SR).decodeAudioData(await blob.arrayBuffer())
    .catch(() => { throw new Error('this browser cannot read that file'); });
  if (buf.numberOfChannels <= 2) return buf;
  const mix = new OfflineAudioContext(2, buf.length, SR); // surround to stereo
  const src = mix.createBufferSource();
  src.buffer = buf;
  src.connect(mix.destination);
  src.start();
  return mix.startRendering();
}
const sides = (buf) => {
  const L = buf.getChannelData(0).slice();
  return { L, R: buf.numberOfChannels > 1 ? buf.getChannelData(1).slice() : L.slice() };
};
// Only the last few are kept: a decoded song takes about 20 MB a minute.
function keep(max, make) {
  const m = new Map();
  return (key, ...args) => {
    const p = m.get(key) || make(key, ...args);
    m.delete(key);
    m.set(key, p);
    p.catch(() => m.delete(key));
    while (m.size > max) m.delete(m.keys().next().value);
    return p;
  };
}
const songAudio = keep(3, async (id) => {
  const f = await fileOf(id);
  if (!f) throw new Error('This song is no longer in the player');
  return decode(f);
});
const clips = new Map();

export async function audio(url) {
  const [, kind, id] = url.match(/^\/(audio|clip)\/(.+)$/);
  if (kind === 'audio') return songAudio(id);
  if (!clips.has(id)) throw new Error('Could not load the mix');
  return clips.get(id).buffer;
}

const workers = [];
const waiting = [];
const most = small ? 1 : Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
function work(job, urgent = false) {
  return new Promise((ok, no) => {
    waiting[urgent ? 'unshift' : 'push']({ job, ok, no });
    pump();
  });
}
function pump() {
  if (!waiting.length) return;
  let w = workers.find((x) => !x.task);
  if (!w && workers.length < most) {
    const me = (w = { thread: new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }), task: null });
    const finish = (fn) => {
      const t = me.task;
      me.task = null;
      if (t) fn(t);
      pump();
    };
    me.thread.onmessage = ({ data: m }) => finish((t) => (m.error ? t.no(new Error(m.error)) : t.ok(m.result)));
    me.thread.onerror = (e) => {
      workers.splice(workers.indexOf(me), 1);
      me.thread.terminate();
      finish((t) => t.no(new Error(e.message || 'Something went wrong while listening to this song')));
    };
    workers.push(me);
  }
  if (!w) return;
  w.task = waiting.shift();
  const { job } = w.task;
  w.thread.postMessage(job, [job, job.A, job.B].flatMap((x) => (x?.L ? [x.L.buffer, x.R.buffer] : [])));
  pump();
}

// ---------- adding songs ----------
let analysing = 0;
const toAnalyse = [];
const busy = new Set(); // songs whose record this tab is changing right now
function queueAnalysis(t, first = false) {
  if (t.analysis) updating.add(t.id);
  else t.status = 'analyzing';
  busy.add(t.id);
  if (toAnalyse.includes(t)) toAnalyse.splice(toAnalyse.indexOf(t), 1);
  toAnalyse[first ? 'unshift' : 'push'](t);
  nextAnalysis();
}
async function nextAnalysis() {
  if (analysing >= (small ? 1 : 2) || !toAnalyse.length) return;
  const t = toAnalyse.shift();
  analysing++;
  const typed = t.manual?.bpm;
  try {
    const f = await fileOf(t.id);
    if (!f) throw new Error('the audio is missing');
    t.analysis = await work({ kind: 'analyze', ...sides(await decode(f)), bpm: typed, typed: !!typed });
    t.status = 'ready';
    delete t.error;
  } catch (e) {
    if (!t.analysis) Object.assign(t, { status: 'error', error: e.message });
  }
  updating.delete(t.id);
  analysing--;
  changed(t);
  if (!toAnalyse.includes(t)) busy.delete(t.id);
  if (t.manual?.bpm !== typed && lib.tracks[t.id]) queueAnalysis(t, true); // changed while this was running
  nextAnalysis();
}

// Reading the length first avoids unpacking a ten hour mix into memory.
const lengthOf = (blob) => new Promise((ok) => {
  const a = new Audio();
  const url = URL.createObjectURL(blob);
  const end = (v) => (URL.revokeObjectURL(url), a.removeAttribute('src'), ok(v));
  a.onloadedmetadata = () => end(a.duration);
  a.onerror = () => end(NaN);
  setTimeout(end, 8000, NaN);
  a.preload = 'metadata';
  a.src = url;
});

async function saveCover(blob, max) {
  const img = await createImageBitmap(blob);
  const k = Math.min(1, max / img.width);
  const c = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, c.width, c.height);
  const jpg = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.9));
  // the songs of an album share one copy
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await jpg.arrayBuffer()));
  const name = `art-${[...hash.subarray(0, 10)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  await write(['art'], (s) => s('art').put(jpg, name));
  if (!covers.has(name)) covers.set(name, URL.createObjectURL(jpg));
  return name;
}

async function addFile(file) {
  if (!TYPES.test(file.name) && !file.type.startsWith('audio/')) throw new Error('not a supported audio file');
  const secs = await lengthOf(file);
  if (secs > MAX_SECS) throw new Error('longer than 20 minutes');
  if (!(secs > 0)) {
    // no answer: find out now, rather than keeping a song that can never play
    if (file.size > 150e6) throw new Error('this browser cannot read that file');
    await decode(file);
  }
  const tags = await readTags(file);
  const art = tags.picture ? await saveCover(tags.picture, 600).catch(() => null) : null;
  const t = {
    id: uid(12), art, duration: Number.isFinite(secs) ? secs : 0,
    title: tags.title || file.name.replace(/\.[^.]+$/, ''), artist: tags.artist, album: tags.album, trackNo: tags.trackNo, disc: tags.disc,
    added: Math.max(Date.now(), 1 + Math.max(0, ...Object.values(lib.tracks).map((x) => x.added))), status: 'analyzing',
  };
  // a plain Blob: some browsers keep only a reference to a picked File
  const copy = new Blob([await file.arrayBuffer()], { type: file.type });
  await write(['files', 'tracks'], (s) => (s('files').put(copy, t.id), s('tracks').put(t, t.id)));
  lib.tracks[t.id] = t;
  return t;
}

// `folder` turns the songs into a playlist with that name.
export async function addFiles(files, folder = '') {
  let list = [...files];
  if (folder) list = list.filter((f) => TYPES.test(f.name)).sort((a, b) => a.webkitRelativePath.localeCompare(b.webkitRelativePath, undefined, { numeric: true }));
  if (!list.length) return warn('No audio files in there');
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear the songs by itself
  const job = { id: uid(8), title: folder || plural(list.length), done: 0, total: list.length, failed: [] };
  imports.set(job.id, job);
  push();
  const added = [];
  for (const f of list) {
    try {
      const t = await addFile(f);
      added.push(t);
      queueAnalysis(t);
    } catch (e) {
      job.failed.push(`${f.name}: ${e.message}`);
    }
    job.done++;
    push();
  }
  if (folder && added.length) {
    const album = added.every((t) => t.trackNo && t.album === added[0].album);
    if (album) added.sort((a, b) => a.disc - b.disc || a.trackNo - b.trackNo);
    lib.playlists.push({ id: uid(8), name: folder.slice(0, 200), tracks: added.map((t) => t.id) });
  }
  changed();
  setTimeout(() => (imports.delete(job.id), push()), job.failed.length ? 60000 : 1500);
}
const plural = (n) => (n === 1 ? '1 song' : `${n} songs`);

// ---------- editing ----------
const keepOriginal = (t) => (t.orig ||= { title: t.title, artist: t.artist, album: t.album, art: t.art });
function dropArt(art) {
  if (!art || Object.values(lib.tracks).some((t) => t.art === art || t.orig?.art === art)) return;
  write(['art'], (s) => s('art').delete(art)).catch(() => {});
  covers.delete(art);
}
function setArt(t, art) {
  const old = t.art;
  t.art = art;
  if (old !== art) dropArt(old);
}

// ---------- transitions ----------
const rendering = new Map();
let serial = 0;
async function transition(a, b, { mode, secs, seed, avoid, after }) {
  const A = lib.tracks[a];
  const B = lib.tracks[b];
  if (!A?.analysis || !B?.analysis) throw new Error('Song is not ready yet');
  const sameAlbumRun = !!A.album && A.album === B.album && A.artist === B.artist && A.disc === B.disc && A.trackNo && B.trackNo === A.trackNo + 1;
  const [an, bn] = [A, B].map((t) => ({ ...t.analysis, key: keyOf(t) }));
  let plan = planTransition(an, bn, { mode, secs, sameAlbumRun, seed, avoid, after });
  if (plan.type === 'gap') return { type: 'gap', label: plan.label, detail: plan.detail };
  const key = [a, b, ...[an, bn].flatMap((x) => [x.key?.name, x.bpm, x.beats[0], x.downbeat]), mode, secs, seed, avoid.join(), after].join('|');
  for (const c of clips.values()) if (c.key === key) return c.info;
  if (!rendering.has(key)) {
    rendering.set(key, (async () => {
      const [bufA, bufB] = await Promise.all([songAudio(a), songAudio(b)]);
      const render = () => work({ kind: 'render', plan, A: sides(bufA), B: sides(bufB), gainA: A.analysis.gain, gainB: B.analysis.gain }, true);
      const r = await render().catch((e) => {
        if (plan.type !== 'blend') throw e;
        console.warn(`${A.title} > ${B.title}: ${e.message}, using a dissolve instead`);
        plan = dissolve(an, bn, after);
        return render();
      });
      const buffer = new AudioBuffer({ numberOfChannels: 2, length: r.L.length, sampleRate: SR });
      buffer.copyToChannel(r.L, 0);
      buffer.copyToChannel(r.R, 1);
      const id = `mix-${++serial}`;
      const info = { type: plan.type, label: plan.label, detail: plan.detail || '', lead: plan.lead, exit: plan.exit, clip: id, ...r.info };
      clips.set(id, { key, buffer, info });
      while (clips.size > 5) clips.delete(clips.keys().next().value);
      return info;
    })().finally(() => rendering.delete(key)));
  }
  return rendering.get(key);
}

// ---------- the same requests the desktop server answers ----------
export async function api(url, { method = 'GET', body } = {}) {
  const { pathname: p, searchParams: q } = new URL(url, 'http://x');
  const data = typeof body === 'string' ? JSON.parse(body) : {};
  let m;
  if (p === '/api/transition')
    return transition(q.get('a'), q.get('b'), {
      mode: ['auto', ...STYLES, 'crossfade', 'off'].includes(q.get('mode')) ? q.get('mode') : 'club',
      secs: 6,
      seed: Number(q.get('seed')) || 0,
      after: Number(q.get('after')) || 0,
      avoid: (q.get('avoid') || '').split(',').filter((x) => LEADS[x] || EXITS[x] || DISSOLVES[x]).sort(),
    });
  if (p === '/api/tracks') {
    const { ids, set } = data;
    const list = ids.map((id) => lib.tracks[id]).filter(Boolean);
    for (const t of list) {
      if ('liked' in set) t.liked = !!set.liked;
      const text = ['title', 'artist', 'album'].filter((k) => typeof set[k] === 'string');
      if (text.length) keepOriginal(t);
      for (const k of text) {
        const v = set[k].trim().slice(0, 300);
        if (v || k !== 'title') t[k] = v;
      }
      const manual = { ...t.manual };
      if ('bpm' in set) manual.bpm = set.bpm >= 40 && set.bpm <= 250 ? Number(set.bpm) : undefined;
      if ('key' in set) manual.key = parseKey(set.key)?.name;
      const old = t.manual?.bpm;
      if (manual.bpm || manual.key) t.manual = manual;
      else delete t.manual;
      if (old !== manual.bpm && t.status !== 'error') queueAnalysis(t, true);
    }
    changed(...list);
    return { ok: true };
  }
  if (p === '/api/cover') {
    const list = (q.get('ids') || '').split(',').map((x) => lib.tracks[x]).filter(Boolean);
    if (!list.length) throw new Error('No songs selected');
    if (body.size > 40e6) throw new Error('That image is too big');
    const art = await saveCover(body, 1200).catch(() => { throw new Error('That file is not an image I can read'); });
    for (const t of list) (keepOriginal(t), setArt(t, art));
    changed(...list);
    return { ok: true };
  }
  if (p === '/api/reset') {
    const list = data.ids.map((id) => lib.tracks[id]).filter(Boolean);
    for (const t of list) {
      if (t.manual) {
        const typed = t.manual.bpm;
        delete t.manual;
        if (typed) queueAnalysis(t, true);
      }
      if (!t.orig) continue;
      const { art, ...rest } = t.orig;
      Object.assign(t, rest);
      delete t.orig;
      setArt(t, art);
    }
    changed(...list);
    return { ok: true };
  }
  if (p === '/api/playlists') {
    const pl = { id: uid(8), name: String(data.name || '').trim().slice(0, 200) || 'New playlist', tracks: (data.ids || []).filter((x) => lib.tracks[x]) };
    lib.playlists.push(pl);
    changed();
    return { id: pl.id };
  }
  if ((m = p.match(/^\/api\/playlists\/([\w-]+)$/))) {
    if (method === 'DELETE') lib.playlists = lib.playlists.filter((x) => x.id !== m[1]);
    else {
      const pl = lib.playlists.find((x) => x.id === m[1]);
      if (!pl) throw new Error('Playlist not found');
      if (typeof data.name === 'string' && data.name.trim()) pl.name = data.name.trim().slice(0, 200);
      for (const id of data.add || []) if (lib.tracks[id] && !pl.tracks.includes(id)) pl.tracks.push(id);
      if (data.remove) pl.tracks = pl.tracks.filter((x) => !data.remove.includes(x));
    }
    changed();
    return { ok: true };
  }
  if ((m = p.match(/^\/api\/tracks\/([\w-]+)$/)) && method === 'DELETE') {
    const t = lib.tracks[m[1]];
    if (!t) return { ok: true };
    delete lib.tracks[t.id];
    if (toAnalyse.includes(t)) toAnalyse.splice(toAnalyse.indexOf(t), 1);
    for (const pl of lib.playlists) pl.tracks = pl.tracks.filter((x) => x !== t.id);
    await write(['files', 'tracks'], (s) => (s('files').delete(t.id), s('tracks').delete(t.id)));
    dropArt(t.art);
    dropArt(t.orig?.art);
    changed();
    return { ok: true };
  }
  throw new Error('Not found');
}
