// Scans songs and renders mixes away from the page, so the player never stutters.
import { analyze } from './lib/analyze.js';
import { renderTransition } from './lib/render.js';

onmessage = ({ data: job }) => {
  try {
    if (job.kind === 'analyze') return postMessage({ result: analyze(job.L, job.R, job.bpm, job.typed) });
    const r = renderTransition(job.plan, job.A, job.B, job.gainA, job.gainB);
    // never hand the player a broken clip
    let peak = 0;
    for (const c of [r.L, r.R]) for (let i = 0; i < c.length; i++) peak = Math.max(peak, Math.abs(c[i])); // NaN sticks
    if (!(peak > 0.01)) throw new Error('Mix came out silent');
    const ms = (v) => Math.round(v * 1000) / 1000;
    const [L, R] = [r.L, r.R].map((x) => Float32Array.from(x));
    const info = {
      aOut: r.aOut, bIn: r.bIn, swapAt: r.swapAt, length: L.length / 44100,
      leadAt: r.leadAt, cuts: (r.cuts || []).map(ms), beats: (r.outBeats || []).map(ms),
    };
    postMessage({ result: { L, R, info } }, [L.buffer, R.buffer]);
  } catch (e) {
    postMessage({ error: e.message });
  }
};
