#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loudnorm, measureLoudness, mix, mux, preview, probe, type SfxCue } from './audio.js';
import { buildCues, toSrt, toVtt } from './captions.js';
import { FFMPEG, FFPROBE, run } from './exec.js';
import { estimateMouthCues } from './lipsync.js';
import { parseDict } from './pronounce.js';
import { BUILTIN_PROVIDERS, loadProvider, readLines, synthesizeScript } from './tts/index.js';
import type { Timings } from './types.js';

const HELP = `agentos-studio: toolkit for AgentOS studio agents

  doctor
      Check the tools this machine has: ffmpeg/ffprobe, Python + Kokoro, Rhubarb, Manim, Node.

  tts --lines voice/lines.json --out voice [--provider kokoro|elevenlabs|test-tone|./provider.mjs]
      [--voice af_heart] [--voices voices.json] [--speed 1] [--lang a] [--dict pronunciations.json]
      [--pause 0.25] [--force]
      Synthesize every line (cached by content) into OUT/lines/<id>.wav, then OUT/voice.wav and
      OUT/timings.json (line + word timings). lines.json: [{"id","speaker","text","voice?","speed?","pause_after?","emotion?"}].
      voices.json maps speaker → voice. Defaults come from the channel's studio settings.

  captions --timings voice/timings.json --out voice/captions.srt [--vtt] [--max-chars 42] [--max-lines 2]
  lipsync  --timings voice/timings.json --out voice/visemes.json [--audio voice/voice.wav] [--no-rhubarb]
      Mouth cues (Rhubarb format: A–H, X). Uses Rhubarb Lip Sync when installed, else a word-timing heuristic.

  audio loudnorm --in IN --out OUT [--lufs -14] [--tp -1] [--lra 11]
  audio mix --voice voice.wav [--music bed.mp3] [--music-db -20] [--duck] [--sfx sfx.json] --out mix.wav
      sfx.json: [{"file": "sfx/pop.wav", "at": 12.4, "db": -6}]
  loudness --in FILE                 integrated LUFS, true peak, LRA
  preview  --in IN --out OUT [--height 540]
  mux      --video V --out OUT [--audio A] [--subs S.srt] [--burn-subs]
  probe    --in FILE

Every command prints a JSON result on stdout; progress goes to stderr.`;

type Args = { _: string[]; [k: string]: string | boolean | string[] };

export function parseArgs(argv: string[]): Args {
  const a: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const [k, inline] = t.slice(2).split('=', 2);
      if (inline !== undefined) a[k] = inline;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) a[k] = argv[++i];
      else a[k] = true;
    } else a._.push(t);
  }
  return a;
}

const str = (a: Args, k: string, def?: string): string => {
  const v = a[k];
  if (typeof v === 'string') return v;
  if (def !== undefined) return def;
  throw new Error(`--${k} is required`);
};
const num = (a: Args, k: string, def: number): number => {
  const v = a[k];
  if (typeof v !== 'string') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${k} must be a number`);
  return n;
};
const envNum = (k: string, def: number) => (process.env[k] && Number.isFinite(Number(process.env[k])) ? Number(process.env[k]) : def);
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
const log = (s: string) => process.stderr.write(`${s}\n`);
const ensureDir = (f: string) => fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true });

async function which(cmd: string, args: string[]): Promise<{ ok: boolean; detail: string }> {
  try {
    const r = await run(cmd, args, { timeoutMs: 60_000 });
    const text = (r.stdout || r.stderr).trim().split('\n')[0];
    return { ok: r.code === 0, detail: text || `exit ${r.code}` };
  } catch (e: any) {
    return { ok: false, detail: e?.code === 'ENOENT' ? 'not found' : String(e?.message ?? e) };
  }
}

export async function main(argv: string[]): Promise<unknown> {
  const a = parseArgs(argv);
  const [cmd, sub] = a._;
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
      return HELP;

    case 'doctor': {
      const lufs = envNum('AGENTOS_STUDIO_LUFS', -14);
      const checks: Record<string, { ok: boolean; detail: string; required: boolean }> = {
        ffmpeg: { ...(await which(FFMPEG(), ['-version'])), required: true },
        ffprobe: { ...(await which(FFPROBE(), ['-version'])), required: true },
        kokoro: { ...(await BUILTIN_PROVIDERS.kokoro.check()), required: (process.env.AGENTOS_STUDIO_TTS_PROVIDER ?? 'kokoro') === 'kokoro' },
        elevenlabs: { ...(await BUILTIN_PROVIDERS.elevenlabs.check()), required: process.env.AGENTOS_STUDIO_TTS_PROVIDER === 'elevenlabs' },
        rhubarb: { ...(await which(process.env.AGENTOS_STUDIO_RHUBARB || 'rhubarb', ['--version'])), required: false },
        manim: { ...(await which('manim', ['--version'])), required: false },
        node: { ok: true, detail: process.version, required: true },
      };
      const missing = Object.entries(checks).filter(([, c]) => c.required && !c.ok).map(([k]) => k);
      return { ok: !missing.length, missing, checks, defaults: { tts_provider: process.env.AGENTOS_STUDIO_TTS_PROVIDER ?? 'kokoro', voice: process.env.AGENTOS_STUDIO_VOICE ?? 'af_heart', lufs } };
    }

    case 'tts': {
      const providerName = str(a, 'provider', process.env.AGENTOS_STUDIO_TTS_PROVIDER ?? 'kokoro');
      const provider = await loadProvider(providerName);
      const linesFile = str(a, 'lines');
      const outDir = path.resolve(str(a, 'out', path.dirname(linesFile)));
      const dictFile = typeof a.dict === 'string' ? a.dict : undefined;
      const t = await synthesizeScript({
        lines: readLines(linesFile),
        outDir,
        provider,
        voice: typeof a.voice === 'string' ? a.voice : providerName === (process.env.AGENTOS_STUDIO_TTS_PROVIDER ?? 'kokoro') ? process.env.AGENTOS_STUDIO_VOICE : undefined,
        voices: typeof a.voices === 'string' ? readJson(a.voices) : undefined,
        speed: num(a, 'speed', envNum('AGENTOS_STUDIO_SPEED', 1)),
        lang: str(a, 'lang', 'a'),
        dict: dictFile ? parseDict(readJson(dictFile)) : undefined,
        defaultPause: num(a, 'pause', 0.25),
        force: !!a.force,
        log,
      });
      return { voice: path.join(outDir, t.audio), timings: path.join(outDir, 'timings.json'), duration: t.duration, lines: t.lines.length, provider: t.provider, word_timings: t.lines.every((l) => l.word_source === 'provider') ? 'provider' : 'partly estimated' };
    }

    case 'captions': {
      const timings = readJson(str(a, 'timings')) as Timings;
      const cues = buildCues(timings, { maxChars: num(a, 'max-chars', 42), maxLines: num(a, 'max-lines', 2) });
      const out = str(a, 'out');
      ensureDir(out);
      fs.writeFileSync(out, a.vtt || /\.vtt$/i.test(out) ? toVtt(cues) : toSrt(cues));
      return { out, cues: cues.length };
    }

    case 'lipsync': {
      const timingsFile = str(a, 'timings');
      const timings = readJson(timingsFile) as Timings;
      const out = str(a, 'out');
      ensureDir(out);
      const audio = typeof a.audio === 'string' ? a.audio : path.join(path.dirname(timingsFile), timings.audio);
      if (!a['no-rhubarb'] && fs.existsSync(audio)) {
        const rh = process.env.AGENTOS_STUDIO_RHUBARB || 'rhubarb';
        const dialog = path.join(path.dirname(path.resolve(out)), '.rhubarb-dialog.txt');
        fs.writeFileSync(dialog, timings.lines.map((l) => l.text).join('\n'));
        try {
          const r = await run(rh, ['-f', 'json', '-o', out, '--dialogFile', dialog, '--extendedShapes', 'GHX', audio]);
          if (r.code === 0) {
            const j = readJson(out);
            return { out, source: 'rhubarb', cues: j.mouthCues?.length ?? 0 };
          }
          log(`rhubarb failed (exit ${r.code}); using the heuristic`);
        } catch {
          log('rhubarb not installed; using the word-timing heuristic');
        } finally {
          fs.rmSync(dialog, { force: true });
        }
      }
      const cues = estimateMouthCues(timings);
      fs.writeFileSync(out, JSON.stringify({ metadata: { soundFile: timings.audio, duration: timings.duration, source: 'agentos-studio heuristic' }, mouthCues: cues }, null, 1));
      return { out, source: 'heuristic', cues: cues.length };
    }

    case 'audio': {
      if (sub === 'loudnorm') {
        const out = str(a, 'out');
        ensureDir(out);
        return loudnorm(str(a, 'in'), out, { lufs: num(a, 'lufs', envNum('AGENTOS_STUDIO_LUFS', -14)), tp: num(a, 'tp', envNum('AGENTOS_STUDIO_TP', -1)), lra: num(a, 'lra', 11) });
      }
      if (sub === 'mix') {
        const out = str(a, 'out');
        ensureDir(out);
        const sfx = typeof a.sfx === 'string' ? (readJson(a.sfx) as SfxCue[]).map((s) => ({ ...s, file: path.resolve(path.dirname(a.sfx as string), s.file) })) : undefined;
        return mix({ voice: str(a, 'voice'), music: typeof a.music === 'string' ? a.music : undefined, musicDb: num(a, 'music-db', -20), duck: !!a.duck, sfx, out });
      }
      throw new Error('Usage: agentos-studio audio loudnorm|mix …');
    }

    case 'loudness':
      return measureLoudness(str(a, 'in'), { lufs: envNum('AGENTOS_STUDIO_LUFS', -14), tp: envNum('AGENTOS_STUDIO_TP', -1), lra: 11 });

    case 'preview': {
      const out = str(a, 'out');
      ensureDir(out);
      return preview(str(a, 'in'), out, num(a, 'height', 540));
    }

    case 'mux': {
      const out = str(a, 'out');
      ensureDir(out);
      return mux({ video: str(a, 'video'), audio: typeof a.audio === 'string' ? a.audio : undefined, subs: typeof a.subs === 'string' ? a.subs : undefined, burnSubs: !!a['burn-subs'], out });
    }

    case 'probe': {
      const j = await probe(str(a, 'in'));
      return { duration: Number(j.format?.duration ?? 0), size: Number(j.format?.size ?? 0), format: j.format?.format_name, streams: (j.streams ?? []).map((s: any) => ({ type: s.codec_type, codec: s.codec_name, width: s.width, height: s.height, fps: s.r_frame_rate, sample_rate: s.sample_rate, channels: s.channels })) };
    }

    default:
      throw new Error(`Unknown command "${cmd}". Run agentos-studio help.`);
  }
}

const isMain = (() => {
  try {
    return fs.realpathSync(path.resolve(process.argv[1] ?? '')) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).then(
    (out) => {
      process.stdout.write(typeof out === 'string' ? `${out}\n` : `${JSON.stringify(out, null, 1)}\n`);
    },
    (e) => {
      process.stderr.write(`agentos-studio: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
