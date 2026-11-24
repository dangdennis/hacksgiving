"""Transcribe data/raw/*.mp3 with word-level timestamps into data/words/<id>.json.

Each output file is {"id", "title", "license", "words": [{"w", "s", "e", "p"}]}:
word text, start/end seconds, and Whisper's word probability.
Requires: pip install faster-whisper
"""
import json, os, pathlib, subprocess, sys

import numpy as np
from faster_whisper import WhisperModel

root = pathlib.Path(__file__).resolve().parent.parent
raw, out = root / "data" / "raw", root / "data" / "words"
out.mkdir(parents=True, exist_ok=True)


def load_16k_mono(path):
    """Decode with the system ffmpeg (avoids PyAV version issues)."""
    pcm = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(pcm, dtype=np.float32)


model = WhisperModel(os.environ.get("WHISPER_MODEL", "small.en"), device="cpu", compute_type="int8")

for s in json.loads((root / "corpus" / "sources.json").read_text()):
    dest = out / f"{s['id']}.json"
    if dest.exists():
        continue
    print("transcribe", s["id"], file=sys.stderr, flush=True)
    segments, _ = model.transcribe(load_16k_mono(raw / f"{s['id']}.mp3"), word_timestamps=True, vad_filter=True, beam_size=1)
    words = [
        {"w": w.word.strip(), "s": round(w.start, 3), "e": round(w.end, 3), "p": round(w.probability, 3)}
        for seg in segments for w in (seg.words or []) if w.word.strip()
    ]
    dest.write_text(json.dumps({"id": s["id"], "title": s["title"], "license": s["license"], "words": words}))
    print(" ", len(words), "words", file=sys.stderr, flush=True)
