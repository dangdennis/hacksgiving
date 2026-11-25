"""Forced alignment: replace Whisper's approximate word timestamps with exact ones.

Whisper estimates word times from attention patterns and is often 100 ms or more
off; a word like "supper" gets cut at the silent "pp" and plays as "sup". Here the
text Whisper recognised is aligned to the audio with a CTC speech model
(wav2vec2): it scores every 20 ms frame against every letter, and a Viterbi search
finds the best monotonic placement of all letters. A word therefore can't end
before its last letter has been placed. Deterministic: same audio, same times.

Updates the words in data/remy.db: each word gets aligned "s"/"e" (Whisper's
times stay in "ws"/"we") and an alignment score "a" (0-1, mean letter probability;
-1 when the word has no letters, e.g. "1939", and keeps Whisper's times).
Requires: pip install torch transformers numpy
"""
import json, os, pathlib, subprocess, sys

import numpy as np
import torch
from transformers import Wav2Vec2ForCTC, Wav2Vec2Processor

MODEL = os.environ.get("ALIGN_MODEL", "facebook/wav2vec2-base-960h")
SR = 16000
CHUNK_GAP, CHUNK_MAX = 0.6, 20.0  # split at pauses, keep chunks short

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import db

root = pathlib.Path(__file__).resolve().parent.parent
raw = root / "data" / "raw"


def load_16k_mono(path):
    pcm = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "1", "-ar", str(SR), "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(pcm, dtype=np.float32)


def letters(word):
    """The word as the model's alphabet: A-Z and apostrophe."""
    return "".join(ch for ch in word.upper().replace("’", "'") if ch.isalpha() and ch.isascii() or ch == "'").strip("'")


def viterbi(emission, tokens, blank):
    """CTC forced alignment. emission: [T, V] log-probs; tokens: label ids.
    Returns, for each token, the (first_frame, last_frame) it occupies."""
    T, J = emission.shape[0], len(tokens)
    trellis = np.full((T + 1, J + 1), -np.inf, dtype=np.float32)
    trellis[0, 0] = 0
    trellis[1:, 0] = np.cumsum(emission[:, blank])
    tok = np.asarray(tokens)
    for t in range(T):
        stay = trellis[t, 1:] + emission[t, blank]      # stay on token j (emit blank/repeat)
        move = trellis[t, :-1] + emission[t, tok]        # advance to token j
        trellis[t + 1, 1:] = np.maximum(stay, move)
    # backtrack from the end
    j, path = J, []
    for t in range(T, 0, -1):
        if j == 0:
            break
        stay = trellis[t - 1, j] + emission[t - 1, blank]
        move = trellis[t - 1, j - 1] + emission[t - 1, tok[j - 1]]
        if move >= stay:
            path.append((j - 1, t - 1))
            j -= 1
        elif emission[t - 1, tok[j - 1]] > emission[t - 1, blank]:
            path.append((j - 1, t - 1))  # token j-1 held over this frame
        # otherwise a blank frame: belongs to no letter, so it can't stretch the word
    if j != 0:
        return None
    spans = [[None, None] for _ in range(J)]
    for tj, t in path:
        a, b = spans[tj]
        spans[tj] = [t if a is None else min(a, t), t if b is None else max(b, t)]
    return spans


def align_source(con, source_id, model, processor):
    row = con.execute("SELECT aligned_by FROM sources WHERE id=?", (source_id,)).fetchone()
    if row is None or row[0] == MODEL:
        return
    words = db.load_words(con, source_id)
    for w in words:  # align from Whisper's original times; words that fail keep them
        w["s"], w["e"], w["a"] = w["ws"], w["we"], -1
    audio = load_16k_mono(raw / f"{source_id}.mp3")
    vocab = processor.tokenizer.get_vocab()
    blank, sep = vocab["<pad>"], vocab["|"]

    # chunks of consecutive words
    chunks, cur = [], []
    for i, w in enumerate(words):
        if cur and (w["ws"] - words[cur[-1]]["we"] > CHUNK_GAP or w["we"] - words[cur[0]]["ws"] > CHUNK_MAX):
            chunks.append(cur); cur = []
        cur.append(i)
    if cur:
        chunks.append(cur)

    aligned = 0
    for ci, idx in enumerate(chunks):
        # audio window: generous margins, but not into the neighbouring chunks
        lo = words[idx[0]]["ws"] - 0.5
        hi = words[idx[-1]]["we"] + 0.6
        if ci > 0: lo = max(lo, words[chunks[ci - 1][-1]]["we"] - 0.1)
        if ci + 1 < len(chunks): hi = min(hi, words[chunks[ci + 1][0]]["ws"] + 0.1)
        lo = max(0.0, lo)
        seg = audio[int(lo * SR): int(hi * SR)]
        items = [(i, letters(words[i]["w"])) for i in idx]
        items = [(i, l) for i, l in items if l and all(ch in vocab for ch in l)]
        if not items or len(seg) < SR // 10:
            continue
        tokens, owner = [], []
        for k, (i, l) in enumerate(items):
            if k:
                tokens.append(sep); owner.append(None)
            for ch in l:
                tokens.append(vocab[ch]); owner.append(i)
        with torch.inference_mode():
            inp = processor(seg, sampling_rate=SR, return_tensors="pt").input_values
            logits = model(inp).logits[0]
            emission = torch.log_softmax(logits, dim=-1).numpy()
        if emission.shape[0] < len(tokens):
            continue
        spans = viterbi(emission, tokens, blank)
        if spans is None:
            continue
        sec = len(seg) / SR / emission.shape[0]  # seconds per frame (~0.02)
        probs = np.exp(emission)
        for i, _ in items:
            js = [j for j, o in enumerate(owner) if o == i]
            f0, f1 = spans[js[0]][0], spans[js[-1]][1]
            score = float(np.mean([probs[spans[j][0]:spans[j][1] + 1, tokens[j]].max() for j in js]))
            words[i]["s"] = round(lo + f0 * sec, 3)
            words[i]["e"] = round(lo + (f1 + 1) * sec, 3)
            words[i]["a"] = round(score, 3)
            aligned += 1
    db.save_alignment(con, source_id, words, MODEL)
    print(f"  aligned {aligned}/{len(words)} words", file=sys.stderr, flush=True)


def load_model():
    torch.set_num_threads(int(os.environ.get("ALIGN_THREADS", "0")) or os.cpu_count() or 4)
    return Wav2Vec2ForCTC.from_pretrained(MODEL).eval(), Wav2Vec2Processor.from_pretrained(MODEL)


def main():
    con = db.connect()
    only = set(sys.argv[1:])
    todo = [r[0] for r in con.execute("SELECT id FROM sources WHERE aligned_by IS NOT ? ORDER BY id", (MODEL,))
            if not only or r[0] in only]
    if not todo:
        return
    model, processor = load_model()
    for source_id in todo:
        print("align", source_id, file=sys.stderr, flush=True)
        align_source(con, source_id, model, processor)


if __name__ == "__main__":
    main()
