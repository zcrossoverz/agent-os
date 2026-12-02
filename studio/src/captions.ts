import type { LineTiming, Timings, WordTiming } from './types.js';

export interface Cue {
  start: number;
  end: number;
  text: string;
}

/** Split text into display tokens (keeps punctuation attached to words). */
export function tokenize(text: string): string[] {
  return text
    .replace(/\[([^\]]+)\]\(\/[^)]*\/\)/g, '$1') // strip Kokoro phoneme markup if it leaked into text
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Word timings for the ORIGINAL script text of a line. When the provider's words match the
 * script's words one-to-one we use their times; otherwise (dictionary respellings, numbers read
 * out, no provider timings) we spread the line's time over the words by character count.
 */
export function displayWords(line: LineTiming): WordTiming[] {
  const tokens = tokenize(line.text);
  if (!tokens.length) return [];
  if (line.words.length === tokens.length) return tokens.map((t, i) => ({ text: t, start: line.words[i].start, end: line.words[i].end }));
  const start = line.words.length ? line.words[0].start : line.start;
  const end = line.words.length ? line.words[line.words.length - 1].end : line.end;
  return spreadWords(tokens, start, end);
}

export function spreadWords(tokens: string[], start: number, end: number): WordTiming[] {
  const weights = tokens.map((t) => Math.max(1, t.replace(/[^\p{L}\p{N}]/gu, '').length) + 1);
  const total = weights.reduce((a, b) => a + b, 0);
  const span = Math.max(0, end - start);
  let t = start;
  return tokens.map((text, i) => {
    const d = (span * weights[i]) / total;
    const w = { text, start: round(t), end: round(t + d) };
    t += d;
    return w;
  });
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** Group words into caption cues: ≤ maxChars per line, ≤ maxLines lines, ≤ maxDur seconds, break after sentences. */
export function buildCues(timings: Timings, opts: { maxChars?: number; maxLines?: number; maxDur?: number } = {}): Cue[] {
  const maxChars = opts.maxChars ?? 42;
  const maxLines = opts.maxLines ?? 2;
  const maxDur = opts.maxDur ?? 6;
  const cues: Cue[] = [];
  for (const line of timings.lines) {
    const words = displayWords(line);
    let cur: WordTiming[] = [];
    const flush = () => {
      if (!cur.length) return;
      cues.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: wrap(cur.map((w) => w.text).join(' '), maxChars) });
      cur = [];
    };
    for (const w of words) {
      const candidate = [...cur, w].map((x) => x.text).join(' ');
      const tooLong = wrap(candidate, maxChars).split('\n').length > maxLines;
      const tooSlow = cur.length > 0 && w.end - cur[0].start > maxDur;
      if (cur.length && (tooLong || tooSlow)) flush();
      cur.push(w);
      if (/[.!?…]["')\]]?$/.test(w.text)) flush();
    }
    flush();
  }
  // Never overlap and keep a minimum on-screen time.
  for (let i = 0; i < cues.length; i++) {
    const next = cues[i + 1];
    if (cues[i].end - cues[i].start < 0.7) cues[i].end = cues[i].start + 0.7;
    if (next && cues[i].end > next.start) cues[i].end = Math.max(cues[i].start + 0.1, next.start - 0.01);
    cues[i].end = round(cues[i].end);
  }
  return cues;
}

/** Greedy line wrap at maxChars; returns lines joined with \n. */
export function wrap(text: string, maxChars: number): string {
  const lines: string[] = [];
  let cur = '';
  for (const w of text.split(' ')) {
    if (cur && (cur + ' ' + w).length > maxChars) {
      lines.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  return lines.join('\n');
}

function ts(sec: number, sep: ',' | '.'): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(r).padStart(3, '0')}`;
}

export function toSrt(cues: Cue[]): string {
  return cues.map((c, i) => `${i + 1}\n${ts(c.start, ',')} --> ${ts(c.end, ',')}\n${c.text}\n`).join('\n');
}

export function toVtt(cues: Cue[]): string {
  return `WEBVTT\n\n${cues.map((c) => `${ts(c.start, '.')} --> ${ts(c.end, '.')}\n${c.text}\n`).join('\n')}`;
}
