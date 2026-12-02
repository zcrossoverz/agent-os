import { displayWords } from './captions.js';
import type { Timings } from './types.js';

/**
 * Mouth cues in Rhubarb Lip Sync's format, so scene code can use either source:
 *   A closed (M B P) · B slightly open (most consonants, EE) · C open (EH AE) · D wide (AA)
 *   E rounded (AO ER) · F puckered (OO W) · G teeth on lip (F V) · H tongue (L) · X idle
 */
export type Viseme = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'X';
export interface MouthCue {
  start: number;
  end: number;
  value: Viseme;
}

const DIGRAPHS: [RegExp, Viseme][] = [
  [/^(oo|ou|ow|w|wh)/, 'F'],
  [/^(th|sh|ch|ee|ea|ie|ng)/, 'B'],
  [/^(ph)/, 'G'],
  [/^(ar|ah|au)/, 'D'],
  [/^(or|er|ir|ur|aw)/, 'E'],
];
const LETTER: Record<string, Viseme> = {
  m: 'A', b: 'A', p: 'A',
  f: 'G', v: 'G',
  l: 'H',
  a: 'C', e: 'C', i: 'B', y: 'B',
  o: 'E', u: 'F', w: 'F', q: 'F',
};

/** Rough letter-to-viseme sequence for one word (English spelling heuristics). */
export function wordVisemes(word: string): Viseme[] {
  let w = word.toLowerCase().replace(/[^a-z]/g, '');
  const out: Viseme[] = [];
  while (w.length) {
    const d = DIGRAPHS.find(([re]) => re.test(w));
    if (d) {
      const m = d[0].exec(w)![0];
      out.push(d[1]);
      w = w.slice(m.length);
      continue;
    }
    out.push(LETTER[w[0]] ?? 'B');
    w = w.slice(1);
  }
  // Collapse repeats; a word always opens the mouth at least once.
  const collapsed = out.filter((v, i) => v !== out[i - 1]);
  return collapsed.length ? collapsed : ['B'];
}

/** Heuristic mouth cues from word timings (used when Rhubarb is not installed). */
export function estimateMouthCues(timings: Timings, opts: { minCue?: number } = {}): MouthCue[] {
  const minCue = opts.minCue ?? 0.06;
  const cues: MouthCue[] = [];
  let t = 0;
  const push = (start: number, end: number, value: Viseme) => {
    if (end - start <= 0.001) return;
    const last = cues[cues.length - 1];
    if (last && last.value === value && Math.abs(last.end - start) < 0.002) last.end = end;
    else cues.push({ start: r(start), end: r(end), value });
  };
  for (const line of timings.lines) {
    for (const w of displayWords(line)) {
      if (w.start - t > 0.12 || (!cues.length && w.start > t)) push(t, w.start, 'X');
      else if (w.start > t) cues[cues.length - 1].end = r(w.start);
      let vis = wordVisemes(w.text);
      const dur = Math.max(0, w.end - w.start);
      const maxCues = Math.max(1, Math.floor(dur / minCue));
      if (vis.length > maxCues) vis = vis.filter((_, i) => i % Math.ceil(vis.length / maxCues) === 0);
      const step = dur / vis.length;
      vis.forEach((v, i) => push(w.start + i * step, w.start + (i + 1) * step, v));
      t = Math.max(t, w.end);
    }
  }
  if (timings.duration > t) push(t, timings.duration, 'X');
  for (const c of cues) {
    c.start = r(c.start);
    c.end = r(c.end);
  }
  return cues;
}

const r = (n: number) => Math.round(n * 1000) / 1000;
