#!/usr/bin/env python3
# socialsync-pro-backend/scripts/transcribe.py
# Reconnaissance vocale avec horodatage par mot (faster-whisper), appelée par make-shorts.mjs.
# Usage : python3 transcribe.py <audio.wav> [modèle]
# Sortie sur stdout : {"words": [{"w": "mot", "s": 0.12, "e": 0.40}, ...], "duration": 60.0}
# Les diagnostics vont sur stderr, pour que stdout reste du JSON pur.
import json
import sys

from faster_whisper import WhisperModel


def main() -> int:
    if len(sys.argv) < 2:
        print("usage : transcribe.py <audio.wav> [modèle]", file=sys.stderr)
        return 2

    audio = sys.argv[1]
    model_name = sys.argv[2] if len(sys.argv) > 2 else "small"

    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, info = model.transcribe(
        audio,
        language="fr",
        word_timestamps=True,
        vad_filter=True,
        beam_size=5,
    )

    words = []
    for segment in segments:
        for word in segment.words or []:
            text = (word.word or "").strip()
            if not text:
                continue
            words.append({
                "w": text,
                "s": round(float(word.start), 3),
                "e": round(float(word.end), 3),
            })

    json.dump({"words": words, "duration": round(float(info.duration), 3)}, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
