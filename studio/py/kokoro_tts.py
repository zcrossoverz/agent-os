"""Kokoro TTS bridge for agentos-studio.

Reads a JSON job from stdin:
  {"lang": "a", "lines": [{"id": "s01-01", "text": "...", "voice": "af_heart", "speed": 1.0, "out": "voice/lines/s01-01.wav"}]}
Writes one WAV (24 kHz mono) per line and prints one JSON object per line to stdout:
  {"id": "s01-01", "duration": 3.21, "words": [{"text": "Hello", "start": 0.05, "end": 0.4}, ...]}
Word timestamps come from Kokoro's token output when the installed version provides them.

Requires: pip install kokoro soundfile   (and espeak-ng for out-of-dictionary words)
With --check it only verifies the imports and prints {"ok": true, ...}.
"""
import json
import os
import sys

SAMPLE_RATE = 24000


def check():
    try:
        import kokoro  # noqa: F401
        import soundfile  # noqa: F401
        version = getattr(kokoro, "__version__", "unknown")
        print(json.dumps({"ok": True, "detail": f"kokoro {version}"}))
    except Exception as e:  # pragma: no cover - environment specific
        print(json.dumps({"ok": False, "detail": f"{type(e).__name__}: {e}"}))


def main():
    if "--check" in sys.argv:
        check()
        return
    job = json.load(sys.stdin)
    import numpy as np
    import soundfile as sf
    from kokoro import KPipeline

    pipelines = {}

    def pipeline_for(lang):
        if lang not in pipelines:
            pipelines[lang] = KPipeline(lang_code=lang)
        return pipelines[lang]

    lang = job.get("lang") or "a"
    for line in job["lines"]:
        pipe = pipeline_for(line.get("lang") or lang)
        chunks = []
        words = []
        offset = 0.0
        for result in pipe(line["text"], voice=line["voice"], speed=float(line.get("speed") or 1.0), split_pattern=r"\n+"):
            audio = result.audio
            if audio is None:
                continue
            audio = audio.detach().cpu().numpy() if hasattr(audio, "detach") else np.asarray(audio)
            for tok in getattr(result, "tokens", None) or []:
                start = getattr(tok, "start_ts", None)
                end = getattr(tok, "end_ts", None)
                text = (getattr(tok, "text", "") or "").strip()
                if start is None or end is None or not text or not any(c.isalnum() for c in text):
                    continue
                words.append({"text": text, "start": round(offset + float(start), 3), "end": round(offset + float(end), 3)})
            chunks.append(audio)
            offset += len(audio) / SAMPLE_RATE
        audio = np.concatenate(chunks) if chunks else np.zeros(1, dtype=np.float32)
        os.makedirs(os.path.dirname(os.path.abspath(line["out"])), exist_ok=True)
        sf.write(line["out"], audio, SAMPLE_RATE)
        print(json.dumps({"id": line["id"], "duration": round(len(audio) / SAMPLE_RATE, 3), "words": words}), flush=True)


if __name__ == "__main__":
    main()
