// The middle of the window: the cover, the title and a spectrum. The layout never
// changes between albums; only the colours do, and they come from the cover.
import { loadCover } from './art.js';

const $ = (id) => document.getElementById(id);
const still = matchMedia('(prefers-reduced-motion: reduce)');

export class Stage {
  constructor(onTheme) {
    this.onTheme = onTheme;
    this.layers = [$('artA'), $('artB')];
    this.spec = new Float32Array(32);
    this.bass = 0;
  }

  // Draw a cover once per change; `then` runs when it is on the layer.
  paint(layer, track, then) {
    const key = track ? `${track.art}|${track.art ? '' : track.title}` : '';
    if (layer.key === key) return;
    layer.key = key;
    if (!track) return;
    loadCover(track).then(({ canvas, theme }) => {
      if (layer.key !== key) return;
      layer.width = layer.height = canvas.width;
      layer.getContext('2d').drawImage(canvas, 0, 0);
      then?.(theme);
    });
  }

  frame(s) {
    const main = s.swapped ? s.b : s.a;
    const other = s.b && !s.swapped ? s.b : null;
    const [A, B] = this.layers;
    this.paint(A, main?.track, (theme) => this.onTheme(theme));
    this.paint(B, other?.track);

    // Before the drop the next cover slides in from the side; on the drop it takes over.
    const cut = still.matches ? 0 : s.cutPulse || 0;
    const show = other ? Math.min(0.5, s.pre * 0.5) + cut * 0.12 : 0;
    B.style.clipPath = `inset(0 0 0 ${100 - show * 100}%)`;
    B.style.visibility = show > 0.002 ? 'visible' : 'hidden';

    const live = s.playing ? 1 : 0;
    this.bass += (live * (s.bass || 0) - this.bass) * 0.3;
    $('art').style.transform = still.matches ? '' : `scale(${(1 + this.bass * 0.025).toFixed(4)})`;
    if ($('bigTitle').textContent !== (main?.track.title || '')) $('bigTitle').textContent = main?.track.title || '';
    if ($('bigArtist').textContent !== (main?.track.artist || '')) $('bigArtist').textContent = main?.track.artist || '';
    this.bars(live, s.bands);
  }

  bars(live, bands) {
    const c = $('bars');
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const [w, h] = [Math.round(c.clientWidth * dpr), Math.round(c.clientHeight * dpr)];
    let moving = false;
    for (let i = 0; i < 32; i++) {
      const v = live * (bands?.[i] ?? 0);
      const d = (v - this.spec[i]) * (v > this.spec[i] ? 0.5 : 0.13);
      this.spec[i] += d;
      if (Math.abs(d) > 0.001) moving = true;
    }
    const color = getComputedStyle(document.documentElement).getPropertyValue('--accent');
    if (!moving && c.width === w && c.height === h && color === this.color) return;
    this.color = color;
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    g.fillStyle = color;
    const n = 64; // low notes in the middle, mirrored outwards
    const step = w / n;
    for (let i = 0; i < n; i++) {
      const v = this.spec[Math.floor(Math.abs(i - 31.5))];
      const bar = Math.max(2 * dpr, v * h);
      g.fillRect(i * step + step * 0.2, h - bar, step * 0.6, bar);
    }
  }
}
