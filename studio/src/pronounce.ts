/**
 * Pronunciation dictionary. File format (JSON):
 *   { "Moona": { "ipa": "mˈunə" },          // phonemes, for providers that accept them (Kokoro)
 *     "MoonaLab": { "say": "Moona Lab" },   // respelling, works everywhere
 *     "arrector pili": "uh-REK-ter PIE-lie" } // shorthand for { "say": ... }
 * Keys match whole words/phrases, case-insensitively; longer keys win.
 */
export type PronEntry = { say?: string; ipa?: string };
export type PronDict = Record<string, PronEntry>;

export function parseDict(raw: unknown): PronDict {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Pronunciation dictionary must be a JSON object');
  const out: PronDict = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k.trim()) continue;
    if (typeof v === 'string') out[k] = { say: v };
    else if (v && typeof v === 'object') {
      const e = v as Record<string, unknown>;
      out[k] = { say: typeof e.say === 'string' ? e.say : undefined, ipa: typeof e.ipa === 'string' ? e.ipa.replace(/^\/|\/$/g, '') : undefined };
    }
  }
  return out;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Apply the dictionary. With phonemes=true (Kokoro), IPA entries become Kokoro's inline
 * `[word](/phonemes/)` markup; otherwise the respelling is used (IPA-only entries are left as is).
 */
export function applyDict(text: string, dict: PronDict, opts: { phonemes: boolean }): string {
  const keys = Object.keys(dict).sort((a, b) => b.length - a.length);
  if (!keys.length) return text;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(${keys.map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  const lower = new Map(keys.map((k) => [k.toLowerCase(), dict[k]]));
  return text.replace(re, (m) => {
    const e = lower.get(m.toLowerCase());
    if (!e) return m;
    if (opts.phonemes && e.ipa) return `[${m}](/${e.ipa}/)`;
    return e.say ?? m;
  });
}
