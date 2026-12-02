import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG, mustRun } from '../exec.js';
import type { WordTiming } from '../types.js';
import type { TtsProvider, TtsRequest, TtsResult } from './provider.js';

/** Turn ElevenLabs character alignment into word timings. Exported for tests. */
export function wordsFromAlignment(a: { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] }): WordTiming[] {
  const words: WordTiming[] = [];
  let cur: WordTiming | null = null;
  a.characters.forEach((ch, i) => {
    if (/\s/.test(ch)) {
      if (cur) words.push(cur);
      cur = null;
      return;
    }
    if (!cur) cur = { text: ch, start: a.character_start_times_seconds[i], end: a.character_end_times_seconds[i] };
    else {
      cur.text += ch;
      cur.end = a.character_end_times_seconds[i];
    }
  });
  if (cur) words.push(cur);
  return words.filter((w) => /[\p{L}\p{N}]/u.test(w.text));
}

/**
 * ElevenLabs (paid API, optional). Needs ELEVENLABS_API_KEY in the agent's environment: the
 * runner passes it only if the owner lists it in AGENTOS_STUDIO_ENV. Voice = an ElevenLabs voice ID.
 */
export const elevenlabs: TtsProvider = {
  name: 'elevenlabs',
  sampleRate: 44100,
  supportsPhonemes: false,
  defaultVoice: process.env.ELEVENLABS_VOICE_ID ?? '',

  async synthesize(lines: TtsRequest[], opts): Promise<TtsResult[]> {
    const key = process.env.ELEVENLABS_API_KEY;
    if (!key) throw new Error('ELEVENLABS_API_KEY is not set. The owner must add it on the runner and list it in AGENTOS_STUDIO_ENV.');
    const model = process.env.ELEVENLABS_MODEL_ID ?? 'eleven_multilingual_v2';
    const out: TtsResult[] = [];
    for (const l of lines) {
      if (!l.voice) throw new Error('ElevenLabs needs a voice ID (--voice or ELEVENLABS_VOICE_ID)');
      const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(l.voice)}/with-timestamps?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ text: l.text, model_id: model, voice_settings: { speed: l.speed } }),
      });
      if (!res.ok) throw new Error(`ElevenLabs ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const j = (await res.json()) as any;
      const tmp = path.join(os.tmpdir(), `el-${process.pid}-${l.id}.mp3`);
      fs.writeFileSync(tmp, Buffer.from(j.audio_base64, 'base64'));
      fs.mkdirSync(path.dirname(l.out), { recursive: true });
      await mustRun(FFMPEG(), ['-hide_banner', '-nostats', '-y', '-i', tmp, '-ac', '1', '-ar', String(this.sampleRate), '-c:a', 'pcm_s16le', l.out]);
      fs.rmSync(tmp, { force: true });
      const words = j.alignment ? wordsFromAlignment(j.alignment) : undefined;
      out.push({ id: l.id, duration: words?.length ? words[words.length - 1].end : 0, words });
      opts.log(`elevenlabs: ${l.id}`);
    }
    return out;
  },

  async check() {
    return process.env.ELEVENLABS_API_KEY ? { ok: true, detail: 'API key present' } : { ok: false, detail: 'ELEVENLABS_API_KEY not set (optional provider)' };
  },
};
