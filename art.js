// Cover art helpers: square crops, and the colours each cover gives the player.
const loads = new Map();
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function loadCover(track) {
  const key = track.art || `none:${track.title}`;
  if (!loads.has(key)) {
    loads.set(key, new Promise((done) => {
      const c = document.createElement('canvas');
      c.width = c.height = 768;
      const g = c.getContext('2d', { willReadFrequently: true });
      const finish = () => done({ canvas: c, theme: readTheme(c) });
      if (!track.art) {
        blank(g, track.title);
        return finish();
      }
      const img = new Image();
      img.onload = () => {
        const s = Math.min(img.width, img.height);
        g.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 768, 768);
        finish();
      };
      img.onerror = () => (blank(g, track.title), finish());
      img.src = track.art;
    }));
  }
  return loads.get(key);
}

function blank(g, title) {
  const f = g.createLinearGradient(0, 0, 768, 768);
  f.addColorStop(0, '#d9dbe2');
  f.addColorStop(0.5, '#6d7079');
  f.addColorStop(1, '#17181c');
  g.fillStyle = f;
  g.fillRect(0, 0, 768, 768);
  g.fillStyle = '#fff';
  g.font = '600 460px Bahnschrift, "Segoe UI", sans-serif';
  g.textAlign = 'center';
  g.fillText((title || '?')[0].toUpperCase(), 384, 560);
}

const hsl = (r, g, b) => {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  const d = mx - mn;
  if (d < 1e-4) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, Math.min(1, s), l];
};
const rgb = (h, s, l) => {
  const f = (n) => {
    const k = (n + h / 30) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
};
const css = (c) => `rgb(${c.map((v) => Math.round(v * 255)).join(' ')})`;
const lum = (c) => {
  const [r, g, b] = c.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

// The cover sets every colour: its brightness picks a light or dark background, its
// strongest colour is the accent and tints the background, its next one the glow.
function readTheme(canvas) {
  const n = 48;
  const c = document.createElement('canvas');
  c.width = c.height = n;
  const g = c.getContext('2d');
  g.drawImage(canvas, 0, 0, n, n);
  const d = g.getImageData(0, 0, n, n).data;
  const bins = Array.from({ length: 24 }, () => ({ w: 0, x: 0, y: 0, s: 0 }));
  let light = 0;
  let total = 0;
  for (let i = 0; i < d.length; i += 4) {
    const [h, s, l] = hsl(d[i] / 255, d[i + 1] / 255, d[i + 2] / 255);
    light += l;
    const chroma = s * (1 - Math.abs(2 * l - 1));
    if (chroma < 0.12) continue;
    const b = bins[Math.floor(h / 15) % 24];
    b.w += chroma;
    b.x += Math.cos((h * Math.PI) / 180) * chroma;
    b.y += Math.sin((h * Math.PI) / 180) * chroma;
    b.s += s * chroma;
    total += chroma;
  }
  light /= n * n;
  const hueOf = (b) => ((Math.atan2(b.y, b.x) * 180) / Math.PI + 360) % 360;
  const best = bins.reduce((a, b) => (b.w > a.w ? b : a));
  const mono = total < n * n * 0.012;
  const hue = mono ? 240 : hueOf(best);
  const apart = (b) => Math.abs(((hueOf(b) - hue + 540) % 360) - 180);
  const next = bins.filter((b) => b.w > best.w * 0.15 && apart(b) > 35).sort((p, q) => q.w - p.w)[0];
  const sat = mono ? 0.03 : clamp((best.s / best.w) * 1.3, 0.5, 0.95);
  const dark = light < 0.52;
  // the more colourful the cover, the more colourful the background
  const tint = mono ? 0.03 : clamp((total / (n * n)) * 2.4, 0.22, 0.6);
  const bg = rgb(hue, tint, dark ? 0.075 : 0.93);
  const ink = rgb(hue, mono ? 0.02 : 0.3, dark ? 0.95 : 0.08);
  let accent = ink;
  if (!mono) {
    let l = dark ? 0.55 : 0.45;
    do accent = rgb(hue, sat, l);
    while (contrast(accent, bg) < 4.6 && (l += dark ? 0.02 : -0.02) > 0.05 && l < 0.95);
  }
  const glow = mono ? rgb(hue, 0.04, dark ? 0.3 : 0.72) : rgb(next ? hueOf(next) : hue, sat * 0.85, dark ? 0.3 : 0.74);
  const on = contrast(accent, [1, 1, 1]) > contrast(accent, [0, 0, 0]) ? [1, 1, 1] : [0, 0, 0];
  return { dark, css: { bg: css(bg), ink: css(ink), accent: css(accent), on: css(on), glow: css(glow) } };
}
