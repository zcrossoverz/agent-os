import type { WordTiming } from '../types.js';

export interface TtsRequest {
  id: string;
  /** Text after the pronunciation dictionary. */
  text: string;
  voice: string;
  speed: number;
  emotion?: string;
  /** WAV file to write. */
  out: string;
}

export interface TtsResult {
  id: string;
  /** Seconds of audio written. */
  duration: number;
  /** Word timings relative to the start of this line's file, if the provider reports them. */
  words?: WordTiming[];
}

/**
 * A text-to-speech backend. Built-ins: "kokoro" (local, free, default) and "elevenlabs" (API).
 * A channel can plug in another one with --provider ./my-provider.mjs, a module whose default
 * export implements this interface.
 */
export interface TtsProvider {
  readonly name: string;
  /** Output sample rate of the WAVs it writes. */
  readonly sampleRate: number;
  /** Whether the pronunciation dictionary may use inline IPA (Kokoro's [word](/ipa/) markup). */
  readonly supportsPhonemes: boolean;
  /** Voice used when neither the line nor the command gives one. */
  readonly defaultVoice: string;
  /** Synthesize a batch of lines (providers may process them in one go for speed). */
  synthesize(lines: TtsRequest[], opts: { lang: string; log: (s: string) => void }): Promise<TtsResult[]>;
  /** Quick availability check for `doctor`. */
  check(): Promise<{ ok: boolean; detail: string }>;
}
