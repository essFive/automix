// Reads title, artist, album, track number and cover from the common audio formats.
// Anything it does not understand simply comes back empty.
const bytes = async (blob, from, to) => new Uint8Array(await blob.slice(from, to).arrayBuffer());
const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const safe32 = (b, o) => (b[o] << 21) | (b[o + 1] << 14) | (b[o + 2] << 7) | b[o + 3];
const utf8 = new TextDecoder();
const image = (b) => {
  const type = b[0] === 0xff ? 'image/jpeg' : b[0] === 0x89 ? 'image/png' : ascii(b, 0, 4) === 'RIFF' ? 'image/webp' : ascii(b, 0, 3) === 'GIF' ? 'image/gif' : '';
  return type ? new Blob([b], { type }) : null;
};
const LIMIT = 40e6;

export async function readTags(blob) {
  const t = {};
  try {
    const h = await bytes(blob, 0, 12);
    let at = 0;
    if (ascii(h, 0, 3) === 'ID3') {
      at = 10 + safe32(h, 6);
      if (at < LIMIT) id3(await bytes(blob, 0, at), t);
    }
    const kind = at ? ascii(await bytes(blob, at, at + 4), 0, 4) : ascii(h, 0, 4);
    if (kind === 'fLaC') await flac(blob, at + 4, t);
    else if (kind === 'OggS') ogg(await bytes(blob, 0, 12e6), t);
    else if (kind === 'RIFF') await wav(blob, t);
    else if (ascii(h, 4, 4) === 'ftyp') await mp4(blob, t);
    else if (!t.title) id3v1(await bytes(blob, Math.max(0, blob.size - 128)), t);
  } catch (e) {
    console.warn('Could not read the tags', e);
  }
  const num = (v) => parseInt(v, 10) || null;
  const s = (v) => String(v || '').trim().slice(0, 300);
  return { title: s(t.title), artist: s(t.artist || t.albumArtist), album: s(t.album), trackNo: num(t.track), disc: num(t.disc) || 1, picture: t.picture || null };
}

const ID3 = { TIT2: 'title', TT2: 'title', TPE1: 'artist', TP1: 'artist', TPE2: 'albumArtist', TP2: 'albumArtist', TALB: 'album', TAL: 'album', TRCK: 'track', TRK: 'track', TPOS: 'disc', TPA: 'disc' };
const resync = (b) => {
  const out = new Uint8Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) if (!(b[i] === 0 && i && b[i - 1] === 0xff)) out[n++] = b[i];
  return out.subarray(0, n);
};
function text(b) {
  const body = b.subarray(1);
  let s;
  if (b[0] === 1) s = new TextDecoder(body[0] === 0xfe ? 'utf-16be' : 'utf-16le').decode(body);
  else if (b[0] === 2) s = new TextDecoder('utf-16be').decode(body);
  else s = new TextDecoder(b[0] === 3 ? 'utf-8' : 'windows-1252').decode(body);
  return s.split('\0').map((x) => x.replace(/^\ufeff/, '').trim()).filter(Boolean).join(', ');
}
function id3(all, t) {
  const v = all[3];
  let b = all.subarray(10);
  if (all[5] & 0x80 && v < 4) b = resync(b);
  let p = 0;
  if (all[5] & 0x40 && v > 2) p = v === 4 ? safe32(b, 0) : 4 + u32(b, 0);
  const head = v === 2 ? 6 : 10;
  while (p + head < b.length && b[p]) {
    const id = ascii(b, p, v === 2 ? 3 : 4);
    const size = v === 2 ? (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5] : v === 4 ? safe32(b, p + 4) : u32(b, p + 4);
    let f = b.subarray(p + head, p + head + size);
    const flags = v === 4 ? b[p + 9] : 0;
    if (flags & 1) f = f.subarray(4);
    if (flags & 2) f = resync(f);
    if (ID3[id]) t[ID3[id]] ||= text(f);
    if ((id === 'APIC' || id === 'PIC') && !t.picture) {
      let q = id === 'PIC' ? 4 : f.indexOf(0, 1) + 1;
      q++; // picture type
      if (f[0] === 1 || f[0] === 2) {
        while (q + 1 < f.length && (f[q] || f[q + 1])) q += 2;
        q += 2;
      } else q = f.indexOf(0, q) + 1;
      t.picture = image(f.subarray(q));
    }
    p += head + size;
  }
}
function id3v1(b, t) {
  if (ascii(b, 0, 3) !== 'TAG') return;
  const s = (o) => new TextDecoder('windows-1252').decode(b.subarray(o, o + 30)).split('\0')[0].trim();
  Object.assign(t, { title: s(3), artist: s(33), album: s(63), track: b[125] === 0 ? b[126] : 0 });
}

const VORBIS = { TITLE: 'title', ARTIST: 'artist', ALBUMARTIST: 'albumArtist', ALBUM: 'album', TRACKNUMBER: 'track', DISCNUMBER: 'disc' };
function flacPicture(b) {
  let p = 4;
  p += 4 + u32(b, p);
  p += 4 + u32(b, p) + 16;
  return image(b.subarray(p + 4, p + 4 + u32(b, p)));
}
function comments(b, p, t) {
  p += 4 + le32(b, p);
  let n = le32(b, p);
  p += 4;
  while (n-- > 0 && p + 4 <= b.length) {
    const s = b.subarray(p + 4, p + 4 + le32(b, p));
    p += 4 + s.length;
    const eq = s.indexOf(61);
    const k = ascii(s, 0, Math.min(eq, 40)).toUpperCase();
    if (VORBIS[k]) {
      const v = utf8.decode(s.subarray(eq + 1));
      const at = VORBIS[k];
      t[at] = t[at] && at === 'artist' ? `${t[at]}, ${v}` : t[at] || v;
    }
    if (k === 'METADATA_BLOCK_PICTURE' && !t.picture) t.picture = flacPicture(Uint8Array.from(atob(utf8.decode(s.subarray(eq + 1))), (c) => c.charCodeAt(0)));
  }
}
async function flac(blob, p, t) {
  for (let last = false; !last && p < blob.size; ) {
    const h = await bytes(blob, p, p + 4);
    last = !!(h[0] & 0x80);
    const [type, size] = [h[0] & 0x7f, (h[1] << 16) | (h[2] << 8) | h[3]];
    if (type === 4) comments(await bytes(blob, p + 4, p + 4 + size), 0, t);
    if (type === 6 && !t.picture) t.picture = flacPicture(await bytes(blob, p + 4, p + 4 + size));
    p += 4 + size;
  }
}
function ogg(b, t) {
  // glue the pages of the second packet back together
  const parts = [];
  let packet = 0;
  for (let p = 0; p + 27 < b.length && packet < 2 && ascii(b, p, 4) === 'OggS'; ) {
    const n = b[p + 26];
    let q = p + 27 + n;
    for (let i = 0; i < n; i++) {
      const size = b[p + 27 + i];
      if (packet === 1) parts.push(b.subarray(q, q + size));
      q += size;
      if (size < 255) packet++;
    }
    p = q;
  }
  const all = new Uint8Array(parts.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of parts) all.set(x, o), (o += x.length);
  if (ascii(all, 0, 8) === 'OpusTags') comments(all, 8, t);
  else if (ascii(all, 1, 6) === 'vorbis') comments(all, 7, t);
}
async function wav(blob, t) {
  const INFO = { INAM: 'title', IART: 'artist', IPRD: 'album', IPRT: 'track', ITRK: 'track' };
  for (let p = 12; p + 8 < blob.size; ) {
    const h = await bytes(blob, p, p + 8);
    const [id, size] = [ascii(h, 0, 4), le32(h, 4)];
    if (/^id3 $/i.test(id) && size < LIMIT) id3(await bytes(blob, p + 8, p + 8 + size), t);
    if (id === 'LIST' && size < 1e6) {
      const b = await bytes(blob, p + 8, p + 8 + size);
      if (ascii(b, 0, 4) === 'INFO')
        for (let q = 4; q + 8 < b.length; ) {
          const n = le32(b, q + 4);
          const k = INFO[ascii(b, q, 4)];
          if (k) t[k] ||= utf8.decode(b.subarray(q + 8, q + 8 + n)).split('\0')[0];
          q += 8 + n + (n & 1);
        }
    }
    p += 8 + size + (size & 1);
  }
}
async function mp4(blob, t) {
  const NAMES = { '\xa9nam': 'title', '\xa9ART': 'artist', aART: 'albumArtist', '\xa9alb': 'album' };
  for (let p = 0; p + 8 <= blob.size; ) {
    const h = await bytes(blob, p, p + 16);
    let size = u32(h, 0);
    if (size === 1) size = u32(h, 8) * 2 ** 32 + u32(h, 12);
    if (!size) size = blob.size - p;
    if (size < 8) return;
    if (ascii(h, 4, 4) === 'moov' && size < LIMIT) return walk(await bytes(blob, p + 8, p + size));
    p += size;
  }
  function walk(b, inList = false) {
    for (let p = 0; p + 8 <= b.length; ) {
      const size = u32(b, p);
      if (size < 8) return;
      const id = ascii(b, p + 4, 4);
      const inner = b.subarray(p + 8, p + size);
      if (inList) {
        const v = inner.subarray(16, u32(inner, 0));
        if (NAMES[id]) t[NAMES[id]] ||= utf8.decode(v);
        if (id === 'trkn') t.track = v[3];
        if (id === 'disk') t.disc = v[3];
        if (id === 'covr' && !t.picture) t.picture = image(v);
      } else if (id === 'udta') walk(inner);
      else if (id === 'meta') walk(ascii(inner, 4, 4) === 'hdlr' ? inner : inner.subarray(4));
      else if (id === 'ilst') walk(inner, true);
      p += size;
    }
  }
}
