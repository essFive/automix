import { Engine } from './engine.js';
import { Stage } from './stage.js';
import { addFiles, api, audio, listen } from './backend.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const time = (s) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
const store = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const send = (method, url, data) => api(url, { method, body: JSON.stringify(data) }).catch((e) => toast(e.message));
let toastTimer;
function toast(msg) {
  $('toast').textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').textContent = ''), 3500);
}
const el = (tag, props = {}, ...kids) => {
  const { aria, ...rest } = props;
  const n = Object.assign(document.createElement(tag), rest);
  for (const [k, v] of Object.entries(aria || {})) n.setAttribute(k === 'role' ? k : `aria-${k}`, v);
  n.append(...kids.filter((k) => k != null));
  return n;
};
const icon = (id) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#i-${id}`);
  s.append(u);
  return s;
};
const iconBtn = (id, label, onclick, extra = '') => el('button', { className: `icon ${extra}`, title: label, aria: { label }, onclick: (e) => (e.stopPropagation(), onclick(e)) }, icon(id));
const cover = (t, tag = 'div') => {
  const d = el(tag, { className: 'cover' });
  if (t?.art) d.style.backgroundImage = `url("${t.art}")`;
  return d;
};

// ---------- state ----------
const lib = { tracks: new Map(), playlists: [], importing: [], loaded: false };
let view = store.get('view', 'all');
const track = (id) => lib.tracks.get(id);
const engine = new Engine({ track, api, audio, onChange: () => drawPlayer(), onError: toast });
engine.volume = Number(store.get('vol', 0.8));
engine.mode = { automix: 'club' }[store.get('mode', 'club')] || store.get('mode', 'club');
engine.shuffle = store.get('shuffle') === '1';
engine.loop = store.get('loop', 'off');
window.engine = engine;

const byAge = () => [...lib.tracks.values()].sort((a, b) => a.added - b.added);
const listOf = (id) => {
  if (id === 'all') return byAge();
  if (id === 'liked') return byAge().filter((t) => t.liked);
  return (lib.playlists.find((p) => p.id === id)?.tracks || []).map(track).filter(Boolean);
};
const shown = () => {
  const q = $('search').value.trim().toLowerCase();
  const list = listOf(view);
  return q ? list.filter((t) => `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(q)) : list;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ---------- library ----------
$('newList').onclick = () => newList();
function drawLibrary() {
  if (!['all', 'liked'].includes(view) && !lib.playlists.some((p) => p.id === view)) view = 'all';
  const liked = listOf('liked');
  const tabs = [{ id: 'all', name: 'All songs' }, ...(liked.length ? [{ id: 'liked', name: 'Liked' }] : []), ...lib.playlists];
  $('shelf').replaceChildren(
    ...tabs.map((p) => {
      const own = p.id !== 'all' && p.id !== 'liked';
      const songs = listOf(p.id);
      const open = el('button', { className: 'go', title: p.name, onclick: () => ((view = p.id), store.set('view', view), ($('songs').scrollTop = 0), drawLibrary()) }, el('b', { textContent: p.name }), el('small', { textContent: plural(songs.length, 'song') }));
      if (p.id === view) open.setAttribute('aria-current', 'true');
      const b = el('div', { className: `tile${p.id === view ? ' on' : ''}` }, cover(songs[0]), open,
        own ? iconBtn('more', `Options for ${p.name}`, (e) => {
          const r = e.currentTarget.getBoundingClientRect();
          listMenu(p.id, r.right, r.bottom);
        }) : null);
      if (own) {
        b.oncontextmenu = (e) => (e.preventDefault(), listMenu(p.id, e.clientX, e.clientY));
        // drop songs on a playlist to add them
        b.ondragover = (e) => e.dataTransfer.types.includes('text/track') && e.preventDefault();
        b.ondrop = (e) => {
          const id = e.dataTransfer.getData('text/track');
          if (id) (e.preventDefault(), addTo(p, id));
        };
      }
      return b;
    }),
  );
  const pl = lib.playlists.find((p) => p.id === view);
  const all = listOf(view);
  const list = shown();
  const ready = list.filter((t) => t.status === 'ready');
  $('listName').textContent = pl?.name || (view === 'liked' ? 'Liked' : 'All songs');
  $('listInfo').textContent = `${plural(all.length, 'song')}, ${Math.round(all.reduce((s, t) => s + (t.duration || 0), 0) / 60)} min`;
  $('playAll').disabled = $('shuffleAll').disabled = !ready.length;
  $('editList').hidden = !pl || !all.length;
  $('listMore').hidden = !pl;
  $('songs').replaceChildren(
    ...(list.length
      ? list.map((t) => songRow(t, ready))
      : [el('p', { className: 'empty', textContent: !lib.loaded ? '' : all.length ? 'No songs match that search.' : view === 'all' ? 'Press Add songs, or drop audio files anywhere in this window. Your songs stay on this device.' : 'Nothing here yet. Right-click a song to add it to a playlist.' })]),
  );
  $('jobs').replaceChildren(
    ...lib.importing.flatMap((j) => [
      el('p', { className: j.error ? 'bad' : '', textContent: j.error || (j.total ? `Importing ${j.title}: ${j.done} of ${j.total}` : j.title) }),
      ...j.failed.map((f) => el('p', { className: 'bad', textContent: f })),
    ]),
  );
  markPlaying();
}

const bpmText = (t) => (t.tempos ? `${t.tempos.join(' → ')} BPM` : t.bpm ? `${t.roughly ? '~' : ''}${t.bpm} BPM` : 'No beat');
function songRow(t, ready) {
  const ok = t.status === 'ready';
  const note = t.status === 'error' ? `Could not read this song: ${t.error}` : ok ? [t.artist, t.album].filter(Boolean).join(' · ') : 'Listening for the beat…';
  const row = el('div', { className: `row${ok ? '' : ' wait'}` },
    cover(t),
    el('button', { className: 'go', title: ok ? `Play ${t.title}` : note, onclick: () => ok && engine.playList(ready.map((x) => x.id), t.id) }, el('b', { textContent: t.title }), el('small', { textContent: note })),
    el('small', { className: 'facts' }, el('span', { textContent: t.busy ? 'Scanning…' : bpmText(t) }), el('span', { textContent: [t.key, time(t.duration || 0)].filter(Boolean).join(' · ') })),
    el('div', { className: 'hover' },
      ok ? iconBtn('playnext', 'Play next', () => playNext(t)) : null,
      ok ? iconBtn('queue', 'Add to queue', () => addQueue(t)) : null,
      iconBtn('more', 'More options', (e) => {
        const r = e.currentTarget.getBoundingClientRect();
        songMenu(t, r.right, r.bottom);
      })),
  );
  row.dataset.id = t.id;
  row.draggable = true;
  row.ondragstart = (e) => (e.dataTransfer.setData('text/track', t.id), (e.dataTransfer.effectAllowed = 'copy'));
  row.oncontextmenu = (e) => (e.preventDefault(), songMenu(t, e.clientX, e.clientY));
  return row;
}

function markPlaying() {
  const id = engine.cur?.id;
  for (const r of $('songs').children) {
    const on = r.dataset.id === id && !!id;
    r.classList.toggle('on', on);
    const eq = r.querySelector('.eq');
    if (on && !eq) r.append(el('div', { className: 'eq' }, el('i'), el('i'), el('i')));
    if (!on && eq) eq.remove();
  }
  document.body.classList.toggle('playing', engine.playing);
}

const playNext = (t) => (toast(`${t.title} plays next`), engine.playNext(t.id));
const addQueue = (t) => (toast(`${t.title} added to the queue`), engine.addToQueue(t.id));
const like = (t) => send('PATCH', '/api/tracks', { ids: [t.id], set: { liked: !t.liked } });
const addTo = (p, id) => send('PATCH', `/api/playlists/${p.id}`, { add: [id] }).then((r) => r && toast(`Added to ${p.name}`));

// ---------- menus ----------
function openMenu(items, x, y) {
  const m = $('menu');
  m.replaceChildren(...items.filter(Boolean).map((i) => {
    if (i === '-') return el('hr');
    if (typeof i === 'string') return el('p', { textContent: i });
    return el('button', { textContent: i[0], aria: { role: 'menuitem' }, onclick: () => (m.hidePopover(), i[1]()) });
  }));
  m.showPopover();
  const r = m.getBoundingClientRect();
  m.style.left = `${clamp(x, 8, innerWidth - r.width - 8)}px`;
  m.style.top = `${clamp(y, 8, innerHeight - r.height - 8)}px`;
  m.querySelector('button')?.focus({ focusVisible: false });
}
$('menu').onkeydown = (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const b = [...$('menu').querySelectorAll('button')];
  b[(b.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1) + b.length) % b.length].focus();
};
function songMenu(t, x, y) {
  const ok = t.status === 'ready';
  const pl = lib.playlists.find((p) => p.id === view);
  const others = lib.playlists.filter((p) => !p.tracks.includes(t.id));
  openMenu([
    ok && ['Play now', () => engine.playList(shown().map((v) => v.id), t.id)],
    ok && ['Play next', () => playNext(t)],
    ok && ['Add to queue', () => addQueue(t)],
    '-',
    [t.liked ? 'Remove like' : 'Like', () => like(t)],
    ['Edit info', () => editSong(t)],
    '-',
    'Add to playlist',
    ...others.map((p) => [p.name, () => addTo(p, t.id)]),
    ['New playlist…', () => newList([t.id])],
    '-',
    pl && ['Remove from this playlist', () => send('PATCH', `/api/playlists/${pl.id}`, { remove: [t.id] })],
    ['Delete from player', () => sure(`Delete ${t.title}?`, 'This removes the song and its audio from the player. You can import it again later.', 'Delete', () => send('DELETE', `/api/tracks/${t.id}`))],
  ], x, y);
}
function listMenu(id, x, y) {
  const p = lib.playlists.find((v) => v.id === id);
  const ids = p.tracks.filter((v) => track(v)?.status === 'ready');
  openMenu([
    ids.length && ['Play', () => (setShuffle(false), engine.playList(p.tracks))],
    ids.length && ['Shuffle', () => (setShuffle(true), engine.playList(p.tracks))],
    ids.length && ['Add all to queue', () => (ids.forEach((v) => engine.addToQueue(v)), toast(`${plural(ids.length, 'song')} added to the queue`))],
    p.tracks.length && ['Edit info', () => editList(p)],
    ['Remove playlist', () => sure(`Remove ${p.name}?`, 'The songs stay in All songs.', 'Remove', () => send('DELETE', `/api/playlists/${p.id}`))],
  ], x, y);
}
function sure(title, text, yes, go) {
  $('sureTitle').textContent = title;
  $('sureText').textContent = text;
  $('sureYes').textContent = yes;
  $('sureBox').returnValue = '';
  $('sureBox').onclose = () => $('sureBox').returnValue === 'yes' && go();
  $('sureBox').showModal();
}
document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => b.closest('dialog').close()));

let nameFor = [];
function newList(ids = []) {
  nameFor = ids;
  $('fName').value = '';
  $('nameBox').showModal();
}
$('nameForm').onsubmit = async () => {
  const r = await send('POST', '/api/playlists', { name: $('fName').value, ids: nameFor });
  if (r) (view = r.id), store.set('view', view);
};

// ---------- editing ----------
let editing = null;
$('fKey').append(el('option', { value: '', textContent: 'Automatic' }),
  ...['minor', 'major'].flatMap((m) => ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'].map((n) => el('option', { textContent: `${n} ${m}` }))));
function openEdit({ ids, first, list }) {
  const shared = (k) => (ids.every((id) => track(id)[k] === first[k]) ? first[k] || '' : '');
  editing = { ids, first, list, file: null, was: {} };
  const set = (k, id, v) => ((editing.was[k] = v), ($(id).value = v));
  set('title', 'fTitle', first.title);
  set('artist', 'fArtist', shared('artist'));
  set('album', 'fAlbum', shared('album'));
  $('fArtist').placeholder = $('fAlbum').placeholder = '';
  if (list && !shared('artist') && ids.some((id) => track(id).artist)) $('fArtist').placeholder = 'Various, leave empty to keep';
  if (list && !shared('album') && ids.some((id) => track(id).album)) $('fAlbum').placeholder = 'Various, leave empty to keep';
  set('list', 'fList', list?.name || '');
  $('editTitle').textContent = list ? 'Edit album info' : 'Edit song info';
  set('bpm', 'fBpm', first.manual?.bpm || '');
  $('fBpm').placeholder = first.bpm && !first.manual?.bpm ? `${first.bpm} (automatic)` : 'Automatic';
  $('fKey').options[0].textContent = first.key && !first.manual?.key ? `${first.key} (automatic)` : 'Automatic';
  set('key', 'fKey', first.manual?.key || '');
  $('fSoundRow').hidden = !!list;
  $('fTitleRow').hidden = !!list;
  $('fListRow').hidden = !list;
  const pl = lib.playlists.find((p) => p.id === view && p.tracks.includes(first.id)) || lib.playlists.find((p) => p.tracks.includes(first.id));
  editing.group = pl;
  $('fAllRow').hidden = !!list || !pl || pl.tracks.length < 2;
  $('fAll').checked = false;
  $('fAllText').textContent = pl ? `Use this artist, album and cover for all ${pl.tracks.length} songs in ${pl.name}` : '';
  $('restore').hidden = !ids.some((id) => track(id).edited);
  $('editCover').style.backgroundImage = first.art ? `url("${first.art}")` : '';
  $('editBox').showModal();
}
const editSong = (t) => openEdit({ ids: [t.id], first: t });
const editList = (p) => openEdit({ ids: p.tracks.filter(track), first: track(p.tracks.find(track)), list: p });
function useCover(file) {
  if (!file?.type.startsWith('image/')) return toast('Pick an image file for the cover');
  editing.file = file;
  $('editCover').style.backgroundImage = `url("${URL.createObjectURL(file)}")`;
}
$('editCover').onclick = () => $('coverFile').click();
$('editCover').ondragover = (e) => e.preventDefault();
$('coverFile').onchange = () => ($('coverFile').files[0] && useCover($('coverFile').files[0]), ($('coverFile').value = ''));
$('edit').onsubmit = async () => {
  const { ids, first, list, file, was, group } = editing;
  const many = $('fAll').checked && group ? group.tracks.filter(track) : ids;
  const changed = {};
  for (const [k, id] of [['artist', 'fArtist'], ['album', 'fAlbum']]) {
    const v = $(id).value.trim();
    if (v !== was[k] || $('fAll').checked) changed[k] = v;
  }
  const own = {};
  if (!list && $('fTitle').value.trim() !== was.title) own.title = $('fTitle').value;
  if (!list && $('fBpm').value !== String(was.bpm)) own.bpm = Number($('fBpm').value) || null;
  if (!list && $('fKey').value !== was.key) own.key = $('fKey').value || null;
  if (Object.keys(own).length) await send('PATCH', '/api/tracks', { ids: [first.id], set: own });
  if (Object.keys(changed).length) await send('PATCH', '/api/tracks', { ids: many, set: changed });
  if (list && $('fList').value.trim() !== was.list) await send('PATCH', `/api/playlists/${list.id}`, { name: $('fList').value });
  if (file) await api(`/api/cover?ids=${many.join(',')}`, { method: 'POST', body: file }).catch((e) => toast(e.message));
  else if ($('fAll').checked && first.art) {
    const blob = await fetch(first.art).then((r) => r.blob());
    await api(`/api/cover?ids=${many.join(',')}`, { method: 'POST', body: blob }).catch((e) => toast(e.message));
  }
};
$('restore').onclick = () => ($('editBox').close(), send('POST', '/api/reset', { ids: editing.ids }).then((r) => r && toast('Original info restored')));
$('nowCover').onclick = () => engine.cur && track(engine.cur.id) && editSong(track(engine.cur.id));

// ---------- queue + transport ----------
let held = null;
function queueRow(it) {
  const t = track(it.id);
  const li = el('li', { className: 'q', draggable: true },
    cover(t),
    el('button', { className: 'go', title: `Play ${t?.title}. Alt + up or down moves it`, onclick: () => engine.play(it) }, el('b', { textContent: t?.title || 'Removed' }), el('small', { className: it.manual ? 'mine' : '', textContent: it.manual ? 'Added by you' : t?.artist || '' })),
    iconBtn('x', 'Remove from queue', () => engine.remove(it.key)));
  li.ondragstart = (e) => ((held = it.key), li.classList.add('held'), e.dataTransfer.setData('text/queue', it.key));
  li.ondragend = () => ((held = null), li.classList.remove('held'));
  li.ondragover = (e) => (e.preventDefault(), li.classList.add('over'));
  li.ondragleave = () => li.classList.remove('over');
  li.ondrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    li.classList.remove('over');
    const id = e.dataTransfer.getData('text/track');
    if (held) engine.move(held, it.key);
    else if (id) {
      engine.queue.splice(engine.queue.indexOf(it), 0, { key: -Date.now(), id, manual: true });
      engine.refresh();
    }
  };
  li.onkeydown = (e) => {
    if (!e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const up = engine.upcoming;
    const i = up.indexOf(it);
    if (e.key === 'ArrowUp' && i > 0) engine.move(it.key, up[i - 1].key);
    if (e.key === 'ArrowDown' && i < up.length - 1) engine.move(it.key, up[i + 2]?.key);
    $('queue').children[engine.upcoming.indexOf(it)]?.querySelector('.go').focus();
  };
  return li;
}
$('queue').ondragover = (e) => e.preventDefault();
$('queue').ondrop = (e) => {
  e.preventDefault();
  const id = e.dataTransfer.getData('text/track');
  if (held) engine.move(held);
  else if (id) addQueue(track(id));
};

const LOOPS = { off: 'Loop: off', all: 'Loop: whole queue', one: 'Loop: this song' };
function drawPlayer() {
  const t = engine.cur && track(engine.cur.id);
  $('title').textContent = t?.title || 'Nothing playing';
  $('artist').textContent = t?.artist || '';
  $('nowCover').style.backgroundImage = t?.art ? `url("${t.art}")` : '';
  $('nowLike').hidden = !t;
  $('nowLike').setAttribute('aria-pressed', !!t?.liked);
  document.title = t ? `${t.title} · AutoMix` : 'AutoMix';
  const on = engine.playing;
  $('play').setAttribute('aria-label', on ? 'Pause' : 'Play');
  $('play').querySelector('.glyph use').setAttribute('href', on ? '#i-pause' : '#i-play');
  $('shuffle').setAttribute('aria-pressed', engine.shuffle);
  $('loop').setAttribute('aria-pressed', engine.loop !== 'off');
  $('loop').classList.toggle('one', engine.loop === 'one');
  $('loop').title = `${LOOPS[engine.loop]} (L)`;
  $('loop').setAttribute('aria-label', LOOPS[engine.loop]);
  const up = engine.upcoming;
  $('queue').replaceChildren(...(up.length ? up.slice(0, 100).map(queueRow) : [el('li', { className: 'empty', textContent: engine.cur ? 'The queue is empty. Hover a song to add it.' : 'Play something to fill the queue.' })]));
  $('clearQueue').hidden = !up.length;
  drawMix();
  markPlaying();
  wave.dirty = true;
  media(t, on);
}

let mixing = false;
function drawMix() {
  const p = engine.position();
  const live = !!p?.clip;
  const m = live ? { to: p.seg.to.item, label: p.clip.label, detail: p.clip.detail } : engine.mix;
  $('mix').className = live ? 'live' : '';
  if (!m) return $('mix').replaceChildren();
  const t = track(m.to.id);
  $('mix').replaceChildren(
    el('div', { className: 'to' }, cover(t), el('div', {}, el('small', { className: 'when', id: 'when', textContent: live ? 'Mixing now' : 'Next' }), el('b', { textContent: t?.title || '' }))),
    el('h2', { textContent: m.busy ? 'Building the mix…' : m.label }),
    el('small', { textContent: m.detail || (m.busy ? ' ' : '') }),
  );
  if (!live && m.from != null)
    $('mix').append(el('div', { className: 'do' },
      el('button', { className: 'solid', title: 'Jump to just before the mix (M)', onclick: () => engine.hearMix() }, 'Hear it'),
      el('button', { className: 'line', title: 'Try a different transition (R)', disabled: !!m.rolling, onclick: () => engine.reroll() }, icon('dice'), m.rolling ? 'Building…' : 'Another')));
}

// ---------- waveform ----------
const wave = { dirty: true, hover: null };
function drawWave(p, t) {
  const c = $('waveform');
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const [w, h] = [Math.round(c.clientWidth * dpr), Math.round(c.clientHeight * dpr)];
  if (c.width !== w || c.height !== h) (c.width = w), (c.height = h);
  const g = c.getContext('2d');
  g.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const [ink, accent, bg] = ['--ink', '--accent', '--bg'].map((k) => css.getPropertyValue(k));
  const peaks = t && engine.peaks.get(t.id);
  const at = t ? clamp((dragging ?? p?.t ?? 0) / t.duration, 0, 1) : 0;
  const m = engine.mix;
  const zone = m?.from != null && m.seg.item === engine.cur && !p?.clip ? m.from / t.duration : null;
  const step = 4 * dpr;
  const n = Math.floor(w / step);
  for (let i = 0; i < n; i++) {
    const x = i / n;
    const v = peaks ? peaks[Math.floor(x * peaks.length)] : 0.04;
    const bar = Math.max(2 * dpr, v * h * 0.94);
    const mix = zone !== null && x >= zone;
    g.globalAlpha = x <= at ? 1 : mix ? 0.8 : 0.3;
    g.fillStyle = mix || x <= at ? accent : ink;
    if (mix && x > at) {
      g.fillRect(i * step, (h - bar) / 2, step * 0.62, Math.max(1, bar * 0.18));
      g.fillRect(i * step, (h + bar) / 2 - bar * 0.18, step * 0.62, Math.max(1, bar * 0.18));
    } else g.fillRect(i * step, (h - bar) / 2, step * 0.62, bar);
  }
  g.globalAlpha = 1;
  if (!t) return;
  // playhead
  const x = clamp(at * w, 1.5 * dpr, w - 1.5 * dpr);
  g.fillStyle = bg;
  g.fillRect(x - 3 * dpr, 0, 6 * dpr, h);
  g.fillStyle = ink;
  g.fillRect(x - 1 * dpr, 0, 2 * dpr, h);
}
let dragging = null;
$('seek').oninput = () => {
  const t = engine.cur && track(engine.cur.id);
  if (t) dragging = $('seek').value * t.duration;
};
$('seek').onchange = () => {
  if (dragging != null) engine.jump(dragging);
  dragging = null;
};
$('wave').onpointermove = (e) => {
  const t = engine.cur && track(engine.cur.id);
  const r = $('wave').getBoundingClientRect();
  const x = clamp((e.clientX - r.left) / r.width, 0, 1);
  $('hint').style.left = `${x * 100}%`;
  $('hint').textContent = t ? time(x * t.duration) : '';
};

// ---------- stage ----------
const stage = new Stage(applyTheme);
let fading = 0;
function applyTheme({ css, dark }) {
  const s = document.documentElement.style;
  for (const [k, v] of Object.entries(css)) s.setProperty(`--${k}`, v);
  s.colorScheme = dark ? 'dark' : 'light';
  fading = performance.now() + 900;
}
let wasSmall = innerWidth <= 820;
function layout() {
  const c = document.body.classList;
  const small = innerWidth <= 820;
  if (small && !c.contains('no-library')) c.add('no-queue');
  if (wasSmall && !small) c.toggle('no-queue', !!store.get('hide-queue'));
  wasSmall = small;
  const px = (n) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(n));
  const left = c.contains('no-library') || small ? 0 : px('--left') + 14;
  const right = c.contains('no-queue') || small ? 0 : px('--right') + 14;
  document.documentElement.style.setProperty('--sl', `${left}px`);
  document.documentElement.style.setProperty('--sr', `${right}px`);
}
function togglePanel(name, on) {
  const hide = document.body.classList.toggle(`no-${name}`, on === undefined ? undefined : !on);
  if (!hide && innerWidth <= 820) document.body.classList.add(name === 'library' ? 'no-queue' : 'no-library');
  store.set(`hide-${name}`, hide ? '1' : '');
  layout();
}
if (innerWidth <= 820 || store.get('hide-queue')) document.body.classList.add('no-queue');
if (store.get('hide-library')) document.body.classList.add('no-library');
addEventListener('resize', layout);
layout();
$('toggleLibrary').onclick = () => togglePanel('library');
$('toggleQueue').onclick = () => togglePanel('queue');
const stageOnly = () => {
  const bare = document.body.classList.contains('no-library') && document.body.classList.contains('no-queue');
  togglePanel('library', bare);
  if (innerWidth > 820 || !bare) togglePanel('queue', bare);
};
$('full').onclick = stageOnly;

// ---------- every frame ----------
const freq = new Uint8Array(1024);
const mean = new Float32Array(32).fill(0.5);
const edges = Array.from({ length: 33 }, (_, i) => Math.max(1, Math.round((45 * Math.pow(12000 / 45, i / 32)) / 21.53)));
function hear() {
  if (!engine.analyser) return {};
  engine.analyser.getByteFrequencyData(freq);
  const bands = [];
  for (let b = 0; b < 32; b++) {
    let v = 0;
    const [lo, hi] = [edges[b], Math.max(edges[b] + 1, edges[b + 1])];
    for (let i = lo; i < hi; i++) v = Math.max(v, freq[i] / 255);
    // react to change, not level: loud masters would otherwise peg every letter
    mean[b] += (v - mean[b]) * 0.02;
    bands.push(clamp(0.22 + (v - mean[b]) * 3.2, 0, 1) * (v > 0.05 ? 1 : 0));
  }
  const avg = (a, b) => bands.slice(a, b).reduce((s, v) => s + v, 0) / (b - a);
  return { bands, bass: clamp(avg(0, 6) * 1.5, 0, 1), high: clamp(avg(22, 32) * 1.3, 0, 1) };
}

function stageState(p) {
  const s = { playing: engine.playing, ...hear(), pre: 0 };
  if (!p) {
    const id = engine.cur?.id ?? shown().find((t) => t.status === 'ready')?.id;
    const t = track(id);
    return t ? { ...s, a: { track: t } } : s;
  }
  if (!p.clip) {
    const t = track(p.item.id);
    return t ? { ...s, a: { track: t } } : s;
  }
  const c = p.clip;
  const [a, b] = [track(p.seg.from.item.id), track(p.seg.to.item.id)];
  if (!a || !b) return s;
  let cutIndex = 0;
  while (cutIndex < c.cuts.length && c.cuts[cutIndex] <= p.clipT) cutIndex++;
  const since = cutIndex ? p.clipT - c.cuts[cutIndex - 1] : 9;
  return {
    ...s,
    a: { track: a },
    b: { track: b },
    swapped: p.swapped,
    pre: clamp(p.clipT / c.swapAt, 0, 1),
    cutPulse: Math.exp(-since * 8),
  };
}

let called = null;
let shownT = -1;
function frame() {
  requestAnimationFrame(frame);
  const p = engine.position();
  stage.frame(stageState(p));
  if (p?.clip && p.clip.lead && p.clipT >= p.clip.leadAt - 0.05 && called !== p.seg && engine.playing) {
    called = p.seg;
    $('call').textContent = p.clip.label.split(' → ')[0];
    $('call').classList.remove('show');
    void $('call').offsetWidth;
    $('call').classList.add('show');
  }
  const t = engine.cur && track(engine.cur.id);
  const now = dragging ?? p?.t ?? 0;
  if (wave.dirty || performance.now() < fading || Math.abs(now - shownT) > 0.05) {
    wave.dirty = false;
    shownT = now;
    drawWave(p, t);
  }
}
requestAnimationFrame(frame);

// A timer, not the frame loop, keeps mixes coming while the window is hidden.
setInterval(() => {
  const p = engine.tick();
  const t = engine.cur && track(engine.cur.id);
  if (!!p?.clip !== mixing) {
    mixing = !!p?.clip;
    drawMix();
  }
  if (!t) return;
  $('t0').textContent = time(dragging ?? p?.t ?? 0);
  $('t1').textContent = time(t.duration);
  if (dragging == null && document.activeElement !== $('seek')) $('seek').value = (p?.t ?? 0) / t.duration;
  $('seek').setAttribute('aria-valuetext', time(p?.t ?? 0));
  const m = engine.mix;
  if (!mixing && m?.from != null && p && $('when')) $('when').textContent = `Mixes in ${time(m.from - p.t)}`;
}, 100);

// ---------- controls ----------
function setShuffle(on) {
  engine.shuffle = on;
  store.set('shuffle', on ? '1' : '');
}
$('playAll').onclick = () => {
  const ids = shown().map((t) => t.id);
  setShuffle(false);
  engine.playList(ids);
};
$('shuffleAll').onclick = () => {
  setShuffle(true);
  engine.playList(shown().map((t) => t.id));
};
$('editList').onclick = () => editList(lib.playlists.find((p) => p.id === view));
$('listMore').onclick = () => {
  const r = $('listMore').getBoundingClientRect();
  listMenu(view, r.right, r.bottom);
};
$('search').oninput = drawLibrary;
$('play').onclick = () => (engine.cur ? engine.toggle() : engine.playList(shown().map((t) => t.id)));
$('next').onclick = () => engine.skip();
$('prev').onclick = () => engine.back();
$('shuffle').onclick = () => (engine.setShuffle(!engine.shuffle), store.set('shuffle', engine.shuffle ? '1' : ''), toast(engine.shuffle ? 'Shuffle on' : 'Shuffle off'));
$('loop').onclick = () => (engine.setLoop({ off: 'all', all: 'one', one: 'off' }[engine.loop]), store.set('loop', engine.loop), toast(LOOPS[engine.loop]));
$('clearQueue').onclick = () => engine.clear();
$('nowLike').onclick = () => like(track(engine.cur.id));
const setVol = (v) => {
  $('vol').value = v;
  $('vol').style.setProperty('--v', `${v * 100}%`);
  engine.setVolume(v);
  store.set('vol', v);
};
$('vol').oninput = () => setVol(Number($('vol').value));
setVol(engine.volume);
$('mode').value = engine.mode;
$('mode').onchange = () => (store.set('mode', $('mode').value), engine.setMode($('mode').value));

addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
  const inField = /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) && e.target.type !== 'range';
  if (inField) return e.key === 'Escape' && e.target.blur();
  const p = engine.position();
  const act = {
    ' ': () => $('play').click(),
    s: () => $('shuffle').click(),
    l: () => $('loop').click(),
    m: () => engine.hearMix(),
    r: () => engine.reroll(),
    f: stageOnly,
    '/': () => (togglePanel('library', true), $('search').focus()),
    ArrowRight: () => (e.shiftKey ? engine.skip() : p && engine.jump(p.t + 5)),
    ArrowLeft: () => (e.shiftKey ? engine.back() : p && engine.jump(Math.max(0, p.t - 5))),
  }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!act || (e.key === ' ' && e.target.tagName === 'BUTTON') || $('menu').matches(':popover-open')) return;
  e.preventDefault();
  act();
});

// ---------- keyboard media keys ----------
let quiet = null;
function media(t, on) {
  if (!('mediaSession' in navigator)) return;
  if (!quiet && on) {
    // Windows only shows media controls for a media element, so loop a silent one.
    const n = 8000 * 10;
    const b = new DataView(new ArrayBuffer(44 + n));
    const txt = (o, s) => [...s].forEach((ch, i) => b.setUint8(o + i, ch.charCodeAt(0)));
    txt(0, 'RIFF'), b.setUint32(4, 36 + n, true), txt(8, 'WAVEfmt '), b.setUint32(16, 16, true), b.setUint16(20, 1, true), b.setUint16(22, 1, true);
    b.setUint32(24, 8000, true), b.setUint32(28, 8000, true), b.setUint16(32, 1, true), b.setUint16(34, 8, true), txt(36, 'data'), b.setUint32(40, n, true);
    for (let i = 0; i < n; i++) b.setUint8(44 + i, 128);
    quiet = new Audio(URL.createObjectURL(new Blob([b], { type: 'audio/wav' })));
    quiet.loop = true;
    const h = { play: () => engine.playing || engine.toggle(), pause: () => engine.playing && engine.toggle(), nexttrack: () => engine.skip(), previoustrack: () => engine.back() };
    for (const [k, f] of Object.entries(h)) navigator.mediaSession.setActionHandler(k, f);
  }
  if (!quiet) return;
  if (on) quiet.play().catch(() => {});
  else quiet.pause();
  navigator.mediaSession.playbackState = on ? 'playing' : 'paused';
  if (t && media.last !== `${t.id}${t.title}${t.art}`) {
    media.last = `${t.id}${t.title}${t.art}`;
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist || '', album: t.album || '', artwork: t.art ? [{ src: t.art, type: 'image/jpeg' }] : [] });
  }
}

// ---------- adding songs ----------
$('addOpen').onclick = () => $('addBox').showModal();
const upload = (files) => addFiles(files);
$('pick').onclick = () => $('files').click();
$('pickFolder').onclick = () => $('folder').click();
$('folder').onchange = async () => {
  $('addBox').close();
  const list = [...$('folder').files];
  await addFiles(list, list[0]?.webkitRelativePath.split('/')[0] || 'New playlist');
  $('folder').value = '';
};
$('files').onchange = async () => {
  $('addBox').close();
  await upload([...$('files').files]);
  $('files').value = '';
};
let depth = 0;
const outside = (e) => e.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (e) => outside(e) && (depth++, document.body.classList.toggle('dragging', !$('editBox').open)));
addEventListener('dragleave', (e) => outside(e) && --depth <= 0 && document.body.classList.remove('dragging'));
addEventListener('dragover', (e) => outside(e) && e.preventDefault());
addEventListener('drop', (e) => {
  if (!outside(e)) return;
  e.preventDefault();
  depth = 0;
  document.body.classList.remove('dragging');
  if ($('editBox').open) return useCover(e.dataTransfer.files[0]);
  upload([...e.dataTransfer.files]);
});

// ---------- live library ----------
listen((d) => {
  const first = !lib.loaded;
  lib.tracks = new Map(d.tracks.map((t) => [t.id, t]));
  // a corrected BPM or key changes how the coming mix should sound
  const sound = [engine.cur?.id, engine.mix?.to?.id].map((id) => track(id)).map((t) => t && `${t.id} ${t.bpm} ${t.key} ${t.busy}`).join();
  lib.playlists = d.playlists;
  const songs = (x) => (x || '').split(',').map((v) => v.split(' ')[0]).join();
  if (sound !== lib.sound && songs(sound) === songs(lib.sound) && !sound.includes('true')) setTimeout(() => engine.ctx && engine.refresh(true));
  lib.sound = sound;
  lib.importing = d.importing;
  lib.loaded = true;
  if (first && view === 'all' && !store.get('view') && lib.playlists[0]) view = lib.playlists[0].id;
  drawLibrary();
  drawPlayer();
}, toast);
