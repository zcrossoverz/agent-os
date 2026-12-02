import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { applyDict, parseDict } from '../src/pronounce.js';
import { buildCues, displayWords, toSrt, toVtt, wrap } from '../src/captions.js';
import { estimateMouthCues, wordVisemes } from '../src/lipsync.js';
import { mixArgs, muxArgs, parseLoudnormJson } from '../src/audio.js';
import { wordsFromAlignment } from '../src/tts/elevenlabs.js';
import { main, parseArgs } from '../src/cli.js';
import type { Timings } from '../src/types.js';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));

describe('pronunciation dictionary', () => {
  const dict = parseDict({ Moona: { ipa: '/mˈunə/', say: 'Moo-nah' }, MoonaLab: { say: 'Moona Lab' }, 'arrector pili': 'uh-REK-ter PIE-lie' });

  it('uses Kokoro phoneme markup when the provider supports it, respelling otherwise', () => {
    expect(applyDict('Hi, I am Moona!', dict, { phonemes: true })).toBe('Hi, I am [Moona](/mˈunə/)!');
    expect(applyDict('Hi, I am Moona!', dict, { phonemes: false })).toBe('Hi, I am Moo-nah!');
  });

  it('matches whole words case-insensitively and prefers longer keys', () => {
    expect(applyDict('Welcome to moonalab.', dict, { phonemes: true })).toBe('Welcome to Moona Lab.');
    expect(applyDict('The Arrector Pili muscle', dict, { phonemes: false })).toBe('The uh-REK-ter PIE-lie muscle');
    expect(applyDict('Moonanana', dict, { phonemes: false })).toBe('Moonanana');
  });
});

const timings = (): Timings => ({
  provider: 'test',
  voice: 'v',
  sample_rate: 24000,
  duration: 6,
  audio: 'voice.wav',
  lines: [
    { id: 'a', text: 'Goosebumps have a second job.', spoken: 'Goosebumps have a second job.', file: 'lines/a.wav', start: 0, end: 2, word_source: 'provider', words: [
      { text: 'Goosebumps', start: 0.1, end: 0.7 }, { text: 'have', start: 0.7, end: 0.9 }, { text: 'a', start: 0.9, end: 1.0 }, { text: 'second', start: 1.0, end: 1.4 }, { text: 'job', start: 1.4, end: 1.9 },
    ] },
    { id: 'b', text: 'Meet MoonaLab, your guide.', spoken: 'Meet Moona Lab, your guide.', file: 'lines/b.wav', start: 2.25, end: 4.25, word_source: 'provider', words: [
      { text: 'Meet', start: 2.3, end: 2.5 }, { text: 'Moona', start: 2.5, end: 2.8 }, { text: 'Lab', start: 2.8, end: 3.1 }, { text: 'your', start: 3.1, end: 3.3 }, { text: 'guide', start: 3.3, end: 4.1 },
    ] },
  ],
});

describe('captions', () => {
  it('keeps provider word times when words match the script, spreads them otherwise', () => {
    const t = timings();
    expect(displayWords(t.lines[0]).map((w) => w.text)).toEqual(['Goosebumps', 'have', 'a', 'second', 'job.']);
    expect(displayWords(t.lines[0])[3]).toEqual({ text: 'second', start: 1.0, end: 1.4 });
    const b = displayWords(t.lines[1]);
    expect(b.map((w) => w.text)).toEqual(['Meet', 'MoonaLab,', 'your', 'guide.']);
    expect(b[0].start).toBe(2.3);
    expect(b[b.length - 1].end).toBeCloseTo(4.1, 3);
  });

  it('builds SRT and VTT cues that break at sentences and never overlap', () => {
    const cues = buildCues(timings());
    expect(cues).toHaveLength(2);
    expect(cues[0].text).toBe('Goosebumps have a second job.');
    expect(cues[0].end).toBeLessThanOrEqual(cues[1].start);
    const srt = toSrt(cues);
    expect(srt).toContain('1\n00:00:00,100 --> 00:00:01,900\nGoosebumps have a second job.');
    expect(toVtt(cues)).toMatch(/^WEBVTT\n\n00:00:00\.100 --> /);
  });

  it('wraps long cues to at most two lines', () => {
    expect(wrap('one two three four five six seven eight nine ten eleven twelve', 20).split('\n').every((l) => l.length <= 20)).toBe(true);
    const long: Timings = { ...timings(), lines: [{ ...timings().lines[0], text: Array.from({ length: 30 }, (_, i) => `word${i}`).join(' '), words: [] }] };
    for (const c of buildCues(long)) expect(c.text.split('\n').length).toBeLessThanOrEqual(2);
  });
});

describe('lip-sync heuristic', () => {
  it('maps spelling to Rhubarb mouth shapes', () => {
    expect(wordVisemes('map')).toEqual(['A', 'C', 'A']);
    expect(wordVisemes('food')).toEqual(['G', 'F', 'B']);
    expect(wordVisemes('love')[0]).toBe('H');
  });

  it('produces contiguous cues with idle mouth in gaps', () => {
    const cues = estimateMouthCues(timings());
    expect(cues[0]).toMatchObject({ start: 0, value: 'X' });
    for (let i = 1; i < cues.length; i++) expect(cues[i].start).toBeCloseTo(cues[i - 1].end, 2);
    expect(cues.some((c) => c.value === 'X' && c.start >= 1.9 && c.end <= 2.31)).toBe(true);
    expect(cues[cues.length - 1].end).toBe(6);
  });
});

describe('ffmpeg argument builders', () => {
  it('ducks the music bed under the voice and delays SFX', () => {
    const args = mixArgs({ voice: 'v.wav', music: 'm.mp3', musicDb: -18, duck: true, sfx: [{ file: 'pop.wav', at: 1.5, db: -6 }], out: 'mix.wav' });
    const fc = args[args.indexOf('-filter_complex') + 1];
    expect(fc).toContain('sidechaincompress');
    expect(fc).toContain('[1:a]volume=-18dB[bed]');
    expect(fc).toContain('adelay=1500|1500,volume=-6dB');
    expect(fc).toContain('amix=inputs=3:duration=first');
    expect(args).toContain('-stream_loop');
  });

  it('muxes soft subtitles as mov_text in MP4', () => {
    const args = muxArgs({ video: 'v.mp4', audio: 'a.wav', subs: 's.srt', out: 'o.mp4' });
    expect(args.join(' ')).toContain('-map 2:0 -c:s mov_text');
    expect(args).toContain('copy');
  });

  it('parses loudnorm output', () => {
    const j = parseLoudnormJson('noise\n[Parsed_loudnorm_0 @ 0x1]\n{\n "input_i" : "-23.10",\n "input_tp" : "-4.20"\n}\n');
    expect(j.input_i).toBe('-23.10');
  });
});

describe('ElevenLabs alignment', () => {
  it('groups characters into words', () => {
    const chars = 'Hi there!'.split('');
    const w = wordsFromAlignment({ characters: chars, character_start_times_seconds: chars.map((_, i) => i * 0.1), character_end_times_seconds: chars.map((_, i) => i * 0.1 + 0.1) });
    expect(w).toEqual([{ text: 'Hi', start: 0, end: 0.2 }, { text: 'there!', start: 0.30000000000000004, end: 0.9 }]);
  });
});

describe('cli', () => {
  it('parses flags', () => {
    expect(parseArgs(['tts', '--lines', 'a.json', '--force', '--speed=1.1'])).toEqual({ _: ['tts'], lines: 'a.json', force: true, speed: '1.1' });
  });

  it.skipIf(!hasFfmpeg)('runs the voice pipeline end to end (test-tone provider): tts → captions → lipsync → mix → loudnorm', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'lines.json'), JSON.stringify([
      { id: 's01-01', speaker: 'host', text: 'Goosebumps have a second job.' },
      { id: 's01-02', speaker: 'host', text: 'Meet MoonaLab.', pause_after: 0.5 },
    ]));
    fs.writeFileSync(path.join(dir, 'dict.json'), JSON.stringify({ MoonaLab: 'Moona Lab' }));
    const voice = path.join(dir, 'voice');
    const tts = (await main(['tts', '--lines', path.join(dir, 'lines.json'), '--out', voice, '--provider', 'test-tone', '--dict', path.join(dir, 'dict.json')])) as any;
    expect(tts.lines).toBe(2);
    expect(fs.existsSync(path.join(voice, 'voice.wav'))).toBe(true);
    const t = JSON.parse(fs.readFileSync(path.join(voice, 'timings.json'), 'utf8')) as Timings;
    expect(t.lines[1].spoken).toBe('Meet Moona Lab.');
    expect(t.lines[1].start).toBeGreaterThan(t.lines[0].end);
    expect(t.duration).toBeGreaterThan(t.lines[1].end);

    // Cached on the second run.
    const again = (await main(['tts', '--lines', path.join(dir, 'lines.json'), '--out', voice, '--provider', 'test-tone', '--dict', path.join(dir, 'dict.json')])) as any;
    expect(again.duration).toBeCloseTo(tts.duration, 2);

    const cap = (await main(['captions', '--timings', path.join(voice, 'timings.json'), '--out', path.join(voice, 'captions.srt')])) as any;
    expect(cap.cues).toBe(2);
    expect(fs.readFileSync(path.join(voice, 'captions.srt'), 'utf8')).toContain('Meet MoonaLab.');

    const lip = (await main(['lipsync', '--timings', path.join(voice, 'timings.json'), '--out', path.join(voice, 'visemes.json'), '--no-rhubarb'])) as any;
    expect(lip.source).toBe('heuristic');

    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', path.join(dir, 'bed.wav')]);
    const mixed = (await main(['audio', 'mix', '--voice', path.join(voice, 'voice.wav'), '--music', path.join(dir, 'bed.wav'), '--duck', '--out', path.join(dir, 'mix.wav')])) as any;
    expect(mixed.duration).toBeCloseTo(t.duration, 0);

    const norm = (await main(['audio', 'loudnorm', '--in', path.join(dir, 'mix.wav'), '--out', path.join(dir, 'mix.norm.wav'), '--lufs', '-14'])) as any;
    expect(Math.abs(norm.after.integrated_lufs - -14)).toBeLessThan(1.5);
    expect(norm.after.true_peak_db).toBeLessThanOrEqual(-0.5);
  });
});
