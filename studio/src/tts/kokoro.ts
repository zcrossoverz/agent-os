import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PYTHON, run } from '../exec.js';
import type { TtsProvider, TtsRequest, TtsResult } from './provider.js';

const SCRIPT = process.env.AGENTOS_STUDIO_KOKORO_SCRIPT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../py/kokoro_tts.py');

/** Kokoro-82M, run locally through Python. Free; supports inline IPA in the dictionary. */
export const kokoro: TtsProvider = {
  name: 'kokoro',
  sampleRate: 24000,
  supportsPhonemes: true,
  defaultVoice: 'af_heart',

  async synthesize(lines: TtsRequest[], opts): Promise<TtsResult[]> {
    const job = { lang: opts.lang, lines: lines.map((l) => ({ id: l.id, text: l.text, voice: l.voice, speed: l.speed, out: l.out })) };
    let r;
    try {
      r = await run(PYTHON(), [SCRIPT], { input: JSON.stringify(job), onStderr: (s) => s.trim() && opts.log(s.trim()) });
    } catch (e: any) {
      if (e?.code === 'ENOENT') throw new Error(`Python not found ("${PYTHON()}"). Set AGENTOS_STUDIO_PYTHON to the Python that has kokoro installed.`);
      throw e;
    }
    if (r.code !== 0) throw new Error(`Kokoro failed (exit ${r.code}): ${r.stderr.trim().split('\n').slice(-6).join('\n')}\nInstall with: pip install kokoro soundfile (and espeak-ng).`);
    const out: TtsResult[] = [];
    for (const line of r.stdout.split('\n')) {
      if (!line.trim().startsWith('{')) continue;
      const j = JSON.parse(line);
      out.push({ id: j.id, duration: Number(j.duration), words: Array.isArray(j.words) && j.words.length ? j.words : undefined });
    }
    if (out.length !== lines.length) throw new Error(`Kokoro returned ${out.length} of ${lines.length} lines`);
    return out;
  },

  async check() {
    try {
      const r = await run(PYTHON(), [SCRIPT, '--check'], { timeoutMs: 120_000 });
      const j = JSON.parse(r.stdout.trim().split('\n').pop() || '{}');
      return { ok: !!j.ok, detail: `${PYTHON()}: ${j.detail ?? r.stderr.trim().slice(-300)}` };
    } catch (e: any) {
      return { ok: false, detail: e?.code === 'ENOENT' ? `Python not found ("${PYTHON()}")` : String(e?.message ?? e) };
    }
  },
};
