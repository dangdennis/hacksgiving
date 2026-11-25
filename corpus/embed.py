"""Meaning search, step 1: cut every recording into natural phrases and embed them.

A phrase is a run of 2-8 consecutive words ending at punctuation or a pause;
longer runs are cut, and phrases of 5+ words are also offered as two halves.
Each phrase gets a 384-number vector from a small sentence-embedding model
(all-MiniLM-L6-v2), stored in the phrases table of data/remy.db. Remy loads them
into memory and finds phrases close in meaning to what Claude wants to say.

  python corpus/embed.py            embed recordings that don't have phrases yet
The speech service (stt_server.py) uses embed_texts() to embed Claude's queries.
Requires: pip install torch transformers numpy
"""
import os, pathlib, sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import db

MODEL = os.environ.get("EMBED_MODEL", "sentence-transformers/all-MiniLM-L6-v2")
PUNCT = ".,!?;:"
_model = None


def _load():
    global _model
    if _model is None:
        import torch
        from transformers import AutoModel, AutoTokenizer
        torch.set_num_threads(int(os.environ.get("EMBED_THREADS", "2")))
        _model = (AutoTokenizer.from_pretrained(MODEL), AutoModel.from_pretrained(MODEL).eval(), torch)
    return _model


def embed_texts(texts, batch=64):
    """Unit-length float32 vectors (mean-pooled), one row per text."""
    tok, model, torch = _load()
    out = []
    for i in range(0, len(texts), batch):
        enc = tok(texts[i:i + batch], padding=True, truncation=True, max_length=48, return_tensors="pt")
        with torch.inference_mode():
            hidden = model(**enc).last_hidden_state
        mask = enc["attention_mask"].unsqueeze(-1).float()
        v = (hidden * mask).sum(1) / mask.sum(1).clamp(min=1e-9)
        v = torch.nn.functional.normalize(v, dim=1)
        out.append(v.numpy().astype(np.float32))
    return np.concatenate(out) if out else np.zeros((0, 384), np.float32)


def phrases(words):
    """(first, last) word ranges of natural phrases."""
    units, cur = [], []
    for i, w in enumerate(words):
        cur.append(i)
        pause = i + 1 < len(words) and words[i + 1]["s"] - w["e"] > 0.35
        if w["w"][-1:] in PUNCT or pause or len(cur) >= 8:
            units.append(cur); cur = []
    if cur:
        units.append(cur)
    out = set()
    for u in units:
        if len(u) >= 2:
            out.add((u[0], u[-1]))
        if len(u) >= 5:                       # halves give more, shorter options
            mid = len(u) // 2
            out.add((u[0], u[mid - 1])); out.add((u[mid], u[-1]))
    return sorted(out)


def text_of(words, a, b):
    return " ".join(w["w"] for w in words[a:b + 1]).strip(PUNCT + " ")


def embed_source(con, source_id):
    words = db.load_words(con, source_id)
    spans = [(a, b) for a, b in phrases(words) if text_of(words, a, b)]
    if not spans:
        return 0
    vecs = embed_texts([text_of(words, a, b) for a, b in spans])
    with con:
        con.execute("DELETE FROM phrases WHERE source_id=?", (source_id,))
        con.executemany("INSERT INTO phrases(source_id, first, last, text, vec) VALUES (?,?,?,?,?)",
                        [(source_id, a, b, text_of(words, a, b), v.tobytes()) for (a, b), v in zip(spans, vecs)])
        con.execute("UPDATE sources SET embedded_by=? WHERE id=?", (MODEL, source_id))
    return len(spans)


def main():
    con = db.connect()
    todo = [r[0] for r in con.execute("SELECT id FROM sources WHERE embedded_by IS NOT ? AND aligned_by IS NOT NULL ORDER BY id", (MODEL,))]
    for source_id in todo:
        n = embed_source(con, source_id)
        print(f"embed {source_id}: {n} phrases", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
