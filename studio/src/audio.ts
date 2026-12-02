import fs from 'node:fs';
import { FFMPEG, FFPROBE, mustRun } from './exec.js';

export interface Loudness {
  integrated_lufs: number;
  true_peak_db: number;
  lra: number;
  threshold: number;
}

/** Parse the JSON block ffmpeg's loudnorm filter prints at the end of stderr. */
export function parseLoudnormJson(stderr: string): Record<string, string> {
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('ffmpeg did not print loudnorm measurements');
  return JSON.parse(stderr.slice(start, end + 1));
}

export async function measureLoudness(file: string, target = { lufs: -14, tp: -1, lra: 11 }): Promise<Loudness> {
  const r = await mustRun(FFMPEG(), ['-hide_banner', '-nostats', '-i', file, '-af', `loudnorm=I=${target.lufs}:TP=${target.tp}:LRA=${target.lra}:print_format=json`, '-f', 'null', '-']);
  const j = parseLoudnormJson(r.stderr);
  return { integrated_lufs: Number(j.input_i), true_peak_db: Number(j.input_tp), lra: Number(j.input_lra), threshold: Number(j.input_thresh) };
}

export function loudnormSecondPassFilter(m: Record<string, string>, target: { lufs: number; tp: number; lra: number }): string {
  return `loudnorm=I=${target.lufs}:TP=${target.tp}:LRA=${target.lra}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true:print_format=json`;
}

/** Two-pass EBU R128 normalization (YouTube plays back at about -14 LUFS). */
export async function loudnorm(input: string, output: string, target = { lufs: -14, tp: -1, lra: 11 }) {
  const p1 = await mustRun(FFMPEG(), ['-hide_banner', '-nostats', '-i', input, '-af', `loudnorm=I=${target.lufs}:TP=${target.tp}:LRA=${target.lra}:print_format=json`, '-f', 'null', '-']);
  const m = parseLoudnormJson(p1.stderr);
  const isVideo = /\.(mp4|mov|mkv|webm)$/i.test(output);
  const args = ['-hide_banner', '-nostats', '-y', '-i', input, '-af', loudnormSecondPassFilter(m, target), '-ar', '48000'];
  if (isVideo) args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k');
  else if (/\.wav$/i.test(output)) args.push('-c:a', 'pcm_s16le');
  args.push(output);
  await mustRun(FFMPEG(), args);
  const after = await measureLoudness(output, target);
  return { before: { integrated_lufs: Number(m.input_i), true_peak_db: Number(m.input_tp), lra: Number(m.input_lra) }, after, target };
}

export interface SfxCue {
  file: string;
  /** Start time in seconds. */
  at: number;
  /** Gain in dB (default 0). */
  db?: number;
}

/** Build the ffmpeg arguments for voice + optional music bed (ducked under the voice) + SFX. */
export function mixArgs(o: { voice: string; music?: string; musicDb?: number; duck?: boolean; sfx?: SfxCue[]; out: string; duration?: number }): string[] {
  const args = ['-hide_banner', '-nostats', '-y', '-i', o.voice];
  const filters: string[] = [];
  const mixIn: string[] = [];
  let idx = 1;
  if (o.music) {
    args.push('-stream_loop', '-1', '-i', o.music);
    const mi = idx++;
    if (o.duck) {
      filters.push(`[0:a]asplit=2[vox][sc]`);
      filters.push(`[${mi}:a]volume=${o.musicDb ?? -20}dB[bed]`);
      filters.push(`[bed][sc]sidechaincompress=threshold=0.03:ratio=8:attack=30:release=500[ducked]`);
      mixIn.push('[vox]', '[ducked]');
    } else {
      filters.push(`[${mi}:a]volume=${o.musicDb ?? -20}dB[bed]`);
      mixIn.push('[0:a]', '[bed]');
    }
  } else mixIn.push('[0:a]');
  for (const [i, s] of (o.sfx ?? []).entries()) {
    args.push('-i', s.file);
    const si = idx++;
    const ms = Math.max(0, Math.round(s.at * 1000));
    filters.push(`[${si}:a]adelay=${ms}|${ms},volume=${s.db ?? 0}dB[sfx${i}]`);
    mixIn.push(`[sfx${i}]`);
  }
  filters.push(`${mixIn.join('')}amix=inputs=${mixIn.length}:duration=first:dropout_transition=0:normalize=0[out]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[out]', '-ar', '48000');
  if (o.duration) args.push('-t', String(o.duration));
  if (/\.wav$/i.test(o.out)) args.push('-c:a', 'pcm_s16le');
  args.push(o.out);
  return args;
}

export async function mix(o: Parameters<typeof mixArgs>[0]) {
  for (const f of [o.voice, o.music, ...(o.sfx ?? []).map((s) => s.file)].filter(Boolean) as string[]) if (!fs.existsSync(f)) throw new Error(`File not found: ${f}`);
  await mustRun(FFMPEG(), mixArgs(o));
  return { out: o.out, duration: await duration(o.out) };
}

export async function probe(file: string): Promise<any> {
  const r = await mustRun(FFPROBE(), ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
  return JSON.parse(r.stdout);
}

export async function duration(file: string): Promise<number> {
  const j = await probe(file);
  return Number(j.format?.duration ?? 0);
}

export async function preview(input: string, output: string, height = 540) {
  await mustRun(FFMPEG(), ['-hide_banner', '-nostats', '-y', '-i', input, '-vf', `scale=-2:${height}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', output]);
  return { out: output, duration: await duration(output) };
}

export function muxArgs(o: { video: string; audio?: string; subs?: string; out: string; burnSubs?: boolean }): string[] {
  const args = ['-hide_banner', '-nostats', '-y', '-i', o.video];
  if (o.audio) args.push('-i', o.audio);
  if (o.subs && !o.burnSubs) args.push('-i', o.subs);
  args.push('-map', '0:v:0');
  if (o.audio) args.push('-map', '1:a:0');
  else args.push('-map', '0:a?');
  if (o.subs && !o.burnSubs) args.push('-map', `${o.audio ? 2 : 1}:0`, '-c:s', /\.webm$/i.test(o.out) ? 'webvtt' : 'mov_text', '-metadata:s:s:0', 'language=eng');
  if (o.subs && o.burnSubs) args.push('-vf', `subtitles=${o.subs.replace(/\\/g, '/').replace(/:/g, '\\:')}`, '-c:v', 'libx264', '-crf', '18', '-preset', 'medium');
  else args.push('-c:v', 'copy');
  args.push('-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', o.out);
  return args;
}

export async function mux(o: Parameters<typeof muxArgs>[0]) {
  await mustRun(FFMPEG(), muxArgs(o));
  return { out: o.out, duration: await duration(o.out) };
}

/** Concatenate WAV segments with silences between them into one WAV (all inputs resampled). */
export async function concatWithPauses(segments: { file: string; pauseAfter: number }[], out: string, sampleRate: number) {
  const args = ['-hide_banner', '-nostats', '-y'];
  const parts: string[] = [];
  segments.forEach((s, i) => {
    args.push('-i', s.file);
    const pad = Math.max(0, s.pauseAfter);
    parts.push(`[${i}:a]aresample=${sampleRate},aformat=channel_layouts=mono,apad=pad_dur=${pad}[a${i}]`);
  });
  const filter = `${parts.join(';')};${segments.map((_, i) => `[a${i}]`).join('')}concat=n=${segments.length}:v=0:a=1[out]`;
  args.push('-filter_complex', filter, '-map', '[out]', '-c:a', 'pcm_s16le', out);
  await mustRun(FFMPEG(), args);
}
