/** A line of the voice script (voice/lines.json), written by the Writer. */
export interface VoiceLine {
  id: string;
  /** Character / speaker key; the channel can map speakers to voices with --voices. */
  speaker?: string;
  text: string;
  voice?: string;
  speed?: number;
  /** Silence after this line in voice.wav, in seconds (default 0.25). */
  pause_after?: number;
  /** Free-form delivery note (emotion, emphasis); providers that support it use it. */
  emotion?: string;
}

export interface WordTiming {
  text: string;
  start: number;
  end: number;
}

export interface LineTiming {
  id: string;
  speaker?: string;
  /** Original script text (what captions show). */
  text: string;
  /** Text sent to the TTS after the pronunciation dictionary. */
  spoken: string;
  file: string;
  /** Position in voice.wav, seconds. */
  start: number;
  end: number;
  /** Word timings relative to voice.wav (absolute), when the provider reports them or estimated. */
  words: WordTiming[];
  /** "provider" when the TTS reported word times, "estimated" when spread by character count. */
  word_source: 'provider' | 'estimated';
}

export interface Timings {
  provider: string;
  voice: string;
  sample_rate: number;
  duration: number;
  audio: string;
  lines: LineTiming[];
}
