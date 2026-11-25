"""Transcribe data/raw/*.mp3 with word-level timestamps into data/words/<id>.json.

Each output file is {"id", "title", "license", "words": [{"w", "s", "e", "p"}]}:
word text, start/end seconds, and Whisper's word probability.
Requires: pip install faster-whisper
"""
import json, os, pathlib, subprocess, sys

import numpy as np

root = pathlib.Path(__file__).resolve().parent.parent
raw, out = root / "data" / "raw", root / "data" / "words"


def load_16k_mono(path):
    """Decode with the system ffmpeg (avoids PyAV version issues)."""
    pcm = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(pcm, dtype=np.float32)


def load_model():
    from faster_whisper import WhisperModel
    return WhisperModel(os.environ.get("WHISPER_MODEL", "small.en"), device="cpu", compute_type="int8",
                        cpu_threads=int(os.environ.get("WHISPER_THREADS", "0")))


def transcribe(model, source_id, title, license):
    """Transcribe data/raw/<source_id>.mp3 into data/words/<source_id>.json; returns the word count."""
    out.mkdir(parents=True, exist_ok=True)
    segments, _ = model.transcribe(load_16k_mono(raw / f"{source_id}.mp3"), word_timestamps=True, vad_filter=True, beam_size=1)
    words = [
        {"w": w.word.strip(), "s": round(w.start, 3), "e": round(w.end, 3), "p": round(w.probability, 3)}
        for seg in segments for w in (seg.words or []) if w.word.strip()
    ]
    (out / f"{source_id}.json").write_text(json.dumps({"id": source_id, "title": title, "license": license, "words": words}))
    return len(words)


def main():
    model = None
    for s in json.loads((root / "corpus" / "sources.json").read_text()):
        if (out / f"{s['id']}.json").exists():
            continue
        model = model or load_model()
        print("transcribe", s["id"], file=sys.stderr, flush=True)
        n = transcribe(model, s["id"], s["title"], s["license"])
        print(" ", n, "words", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
