import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { concatWithPauses, duration } from '../audio.js';
import { spreadWords, tokenize } from '../captions.js';
import { FFMPEG, mustRun } from '../exec.js';
import { applyDict, type PronDict } from '../pronounce.js';
import type { LineTiming, Timings, VoiceLine } from '../types.js';
import { elevenlabs } from './elevenlabs.js';
import { kokoro } from './kokoro.js';
import type { TtsProvider, TtsRequest } from './provider.js';

/** Offline stand-in: a tone per word. For tests and dry runs of the pipeline without a TTS installed. */
export const testTone: TtsProvider = {
  name: 'test-tone',
  sampleRate: 24000,
  supportsPhonemes: false,
  defaultVoice: 'tone',
  async synthesize(lines) {
    const out = [];
    for (const l of lines) {
      const words = tokenize(l.text);
      const dur = Math.max(0.4, (words.length * 0.32) / (l.speed || 1));
      fs.mkdirSync(path.dirname(l.out), { recursive: true });
      await mustRun(FFMPEG(), ['-hide_banner', '-nostats', '-y', '-f', 'lavfi', '-i', `sine=frequency=220:sample_rate=24000:duration=${dur}`, '-ac', '1', '-c:a', 'pcm_s16le', l.out]);
      out.push({ id: l.id, duration: dur, words: spreadWords(words, 0, dur) });
    }
    return out;
  },
  async check() {
    return { ok: true, detail: 'built in (tones, no real speech)' };
  },
};

export const BUILTIN_PROVIDERS: Record<string, TtsProvider> = { kokoro, elevenlabs, 'test-tone': testTone };

/** A built-in provider name, or a path to a module whose default export is a TtsProvider. */
export async function loadProvider(name: string): Promise<TtsProvider> {
  if (BUILTIN_PROVIDERS[name]) return BUILTIN_PROVIDERS[name];
  if (/[\\/]|\.m?js$/.test(name)) {
    const mod = await import(pathToFileURL(path.resolve(name)).href);
    const p = (mod.default ?? mod.provider) as TtsProvider;
    if (!p?.synthesize) throw new Error(`${name} does not export a TTS provider (default export with synthesize())`);
    return p;
  }
  throw new Error(`Unknown TTS provider "${name}". Built in: ${Object.keys(BUILTIN_PROVIDERS).join(', ')}, or a path to a provider module.`);
}

export function readLines(file: string): VoiceLine[] {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const lines: VoiceLine[] = Array.isArray(raw) ? raw : raw.lines;
  if (!Array.isArray(lines) || !lines.length) throw new Error(`${file} must be a JSON array of lines: [{"id": "s01-01", "speaker": "host", "text": "..."}]`);
  const ids = new Set<string>();
  lines.forEach((l, i) => {
    if (!l || typeof l.text !== 'string' || !l.text.trim()) throw new Error(`Line ${i + 1} has no text`);
    l.id = String(l.id ?? `l${String(i + 1).padStart(3, '0')}`);
    if (!/^[\w.-]+$/.test(l.id)) throw new Error(`Line id "${l.id}" may only use letters, digits, _ . -`);
    if (ids.has(l.id)) throw new Error(`Duplicate line id ${l.id}`);
    ids.add(l.id);
  });
  return lines;
}

export interface TtsOptions {
  lines: VoiceLine[];
  outDir: string;
  provider: TtsProvider;
  voice?: string;
  /** speaker → voice */
  voices?: Record<string, string>;
  speed?: number;
  lang?: string;
  dict?: PronDict;
  defaultPause?: number;
  /** Re-synthesize lines even if their cached audio matches. */
  force?: boolean;
  log?: (s: string) => void;
}

/**
 * Synthesize a voice script: one WAV per line (cached by content), then voice.wav with pauses
 * and timings.json with line and word timings relative to voice.wav.
 */
export async function synthesizeScript(o: TtsOptions): Promise<Timings> {
  const log = o.log ?? (() => {});
  const linesDir = path.join(o.outDir, 'lines');
  fs.mkdirSync(linesDir, { recursive: true });
  const cacheFile = path.join(o.outDir, '.tts-cache.json');
  const cache: Record<string, string> = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  const reqs: (TtsRequest & { line: VoiceLine; hash: string })[] = o.lines.map((l) => {
    const voice = l.voice ?? (l.speaker && o.voices?.[l.speaker]) ?? o.voice ?? o.provider.defaultVoice;
    const speed = l.speed ?? o.speed ?? 1;
    const text = o.dict ? applyDict(l.text, o.dict, { phonemes: o.provider.supportsPhonemes }) : l.text;
    const out = path.join(linesDir, `${l.id}.wav`);
    const hash = crypto.createHash('sha1').update(JSON.stringify([o.provider.name, voice, speed, text, l.emotion ?? '', o.lang ?? ''])).digest('hex');
    return { id: l.id, text, voice, speed, emotion: l.emotion, out, line: l, hash };
  });
  const todo = reqs.filter((r) => o.force || cache[r.id] !== r.hash || !fs.existsSync(r.out));
  log(`${o.provider.name}: ${todo.length} of ${reqs.length} lines to synthesize${todo.length < reqs.length ? ' (rest cached)' : ''}`);
  const results = new Map<string, { words?: { text: string; start: number; end: number }[] }>();
  const wordsFile = path.join(o.outDir, '.tts-words.json');
  const savedWords: Record<string, any> = fs.existsSync(wordsFile) ? JSON.parse(fs.readFileSync(wordsFile, 'utf8')) : {};
  if (todo.length) {
    const res = await o.provider.synthesize(todo, { lang: o.lang ?? 'a', log });
    for (const r of res) {
      results.set(r.id, { words: r.words });
      savedWords[r.id] = r.words ?? null;
    }
    for (const r of todo) cache[r.id] = r.hash;
    fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1));
    fs.writeFileSync(wordsFile, JSON.stringify(savedWords));
  }
  // Assemble voice.wav and absolute timings.
  const sampleRate = o.provider.sampleRate;
  const lines: LineTiming[] = [];
  let t = 0;
  const segments: { file: string; pauseAfter: number }[] = [];
  for (const r of reqs) {
    const d = await duration(r.out);
    const pause = r.line.pause_after ?? o.defaultPause ?? 0.25;
    const rel = results.get(r.id)?.words ?? savedWords[r.id] ?? undefined;
    const words = rel?.length ? rel.map((w: any) => ({ text: w.text, start: round(t + w.start), end: round(t + Math.min(w.end, d)) })) : spreadWords(tokenize(r.line.text), t, t + d);
    lines.push({ id: r.id, speaker: r.line.speaker, text: r.line.text, spoken: r.text, file: path.relative(o.outDir, r.out).replace(/\\/g, '/'), start: round(t), end: round(t + d), words, word_source: rel?.length ? 'provider' : 'estimated' });
    segments.push({ file: r.out, pauseAfter: pause });
    t += d + pause;
  }
  const voiceFile = path.join(o.outDir, 'voice.wav');
  await concatWithPauses(segments, voiceFile, sampleRate);
  const timings: Timings = { provider: o.provider.name, voice: o.voice ?? o.provider.defaultVoice, sample_rate: sampleRate, duration: round(await duration(voiceFile)), audio: 'voice.wav', lines };
  fs.writeFileSync(path.join(o.outDir, 'timings.json'), JSON.stringify(timings, null, 1));
  return timings;
}

const round = (n: number) => Math.round(n * 1000) / 1000;
