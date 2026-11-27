"""The word forge: give Remy a voice for a word it has no recording of, by building it
from pieces of words it does have, and never using one that doesn't pass an examination.

  python corpus/forge.py add <word>...   forge each word; an accepted word becomes a tiny
                                         recording of its own (source "fw-<word>") that Remy can use
  python corpus/forge.py eval [n]        test the examiner itself and store a report

How a word is built
  "internet" is split into pieces that exist inside library words: the first piece must start
  a word, the last must end one ("inter" from "internal", "net" from "sunbonnet"). The letters
  are located in the audio by forced alignment (the model in align.py), cut out, levelled and
  cross-faded. Which pieces sound right is not a matter of spelling ("ers" in "hers" is not the
  "ers" in "brewers"), so TypeSafe AI's Jev rates every candidate piece by sound and the
  best-rated combinations are tried first. Without Jev, spelling order is used.

The examination (the same for every candidate)
  Listeners must agree it says the word:
    alone      Whisper small.en hears the word on its own and writes exactly the target (required)
    sentence   Whisper small.en hears it between two real phrases and still writes the target
    second     a different listener agrees: Whisper base.en writes the target, or the letters a
               wav2vec2 CTC model hears are at least 70% the target's
  A candidate passes with "alone" plus at least one of the other two. (Requiring all three turned
  away 60% of real recorded words in the first evaluation, while no impostor passed even "alone".)
  The first candidate to pass is kept; if none passes, the word stays unsaid (and is not retried
  for a week). `eval` checks the examiner against truth it can know: real recorded words must
  pass, and impostors (a real recording of a similar word, "internal" posing as "internet")
  must fail. A person's thumbs-down on the review page overrides everything.
Requires: pip install torch transformers numpy faster-whisper
"""
import difflib, json, os, pathlib, random, re, subprocess, sys, time, urllib.request
from collections import defaultdict

import numpy as np
import torch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import align, db

SR = align.SR
root = pathlib.Path(__file__).resolve().parent.parent
raw = root / "data" / "raw"
tried = root / "data" / "forge"          # every word's best attempt, kept for the review page
PREFIX = "fw-"                           # forged words are sources with this id prefix
LICENSE = "Pieced together from public-domain recordings"
RETRY_DAYS = 7
MAX_CANDIDATES = 6

norm = lambda w: re.sub(r"[^a-z]", "", w.lower())
sim = lambda a, b: difflib.SequenceMatcher(None, a, b).ratio()


def jev_url():
    url = os.environ.get("REMY_TYPESAFE_BASE_URL", "").strip()
    if not url:
        f = root.parent / "connectors" / "REMY_TYPESAFE_BASE_URL"      # where the Sprite build keeps it
        url = f.read_text().strip() if f.exists() else ""
    return url.rstrip("/")


def jev(questions):
    """Ask Jev yes/no questions about how words sound. {key: confidence 0-1}, or None if unavailable."""
    url = jev_url()
    if not url or not questions:
        return None
    body = json.dumps({"model": "jev-latest",
                       "state": "We are judging how English words are pronounced (their sounds, not their spelling).",
                       "questions": {k: {"type": "noul", "instructions": v} for k, v in questions.items()}}).encode()
    for attempt in range(2):
        try:
            req = urllib.request.Request(url + "/v1/systemone", body, {"Content-Type": "application/json"})
            answers = json.loads(urllib.request.urlopen(req, timeout=20).read())["answers"]
            return {k: float(answers[k].get("noul") or 0) for k in questions}
        except Exception as e:  # fall back to spelling order
            print("jev:", e, file=sys.stderr, flush=True); time.sleep(1)
    return None


class Forge:
    def __init__(self, con):
        self.con = con
        self.occ = defaultdict(list)            # word -> [(source, start, end, align score)] from real recordings
        for sid, w, s, e, a in con.execute("SELECT source_id, w, s, e, a FROM words WHERE source_id NOT LIKE 'fw-%'"):
            n = norm(w)
            if len(n) >= 2 and n == re.sub(r"[^a-z']", "", w.lower()).strip("'") and a is not None and a >= 0.55 and 0.18 <= e - s <= 1.3:
                self.occ[n].append((sid, s, e, a))
        self.words = sorted(self.occ)
        self._audio = {}
        self.model, self.processor = align.load_model()
        self.vocab = self.processor.tokenizer.get_vocab()
        self.blank = self.vocab["<pad>"]
        self.id2ch = {i: ch for ch, i in self.vocab.items()}
        from faster_whisper import WhisperModel
        threads = int(os.environ.get("WHISPER_THREADS", "4"))
        self.small = WhisperModel("small.en", device="cpu", compute_type="int8", cpu_threads=threads)
        self.base = WhisperModel("base.en", device="cpu", compute_type="int8", cpu_threads=threads)
        self.left, self.right = self._carrier()

    # ---------- audio ----------
    def audio(self, sid):
        if sid not in self._audio:
            if len(self._audio) > 6:
                self._audio.pop(next(iter(self._audio)))
            self._audio[sid] = align.load_16k_mono(raw / f"{sid}.mp3")
        return self._audio[sid]

    @staticmethod
    def level(x):
        x = x.astype(np.float32).copy()
        return x * (0.08 / (np.sqrt(np.mean(x ** 2)) + 1e-6))

    def emission(self, seg):
        with torch.inference_mode():
            logits = self.model(self.processor(seg, sampling_rate=SR, return_tensors="pt").input_values).logits[0]
        return torch.log_softmax(logits, dim=-1).numpy()

    def letter_times(self, sid, s, e, word):
        """Where each letter of `word` starts in this occurrence, and where the word ends."""
        lo = max(0.0, s - 0.12)
        seg = self.audio(sid)[int(lo * SR): int((e + 0.12) * SR)]
        tokens = [self.vocab[ch] for ch in word.upper()]
        em = self.emission(seg)
        if em.shape[0] < len(tokens):
            return None
        spans = align.viterbi(em, tokens, self.blank)
        if spans is None or any(a is None for a, _ in spans):
            return None
        sec = len(seg) / SR / em.shape[0]
        starts = [lo + spans[0][0] * sec]
        for k in range(1, len(spans)):          # cut half way between one letter's end and the next one's start
            starts.append(lo + (spans[k - 1][1] + 1 + spans[k][0]) / 2 * sec)
        return starts, lo + (spans[-1][1] + 1) * sec

    def cut(self, src, a, b):
        """Letters [a, b) of the clearest recording of the word `src`."""
        sid, s, e, _ = max(self.occ[src], key=lambda o: o[3])
        lt = self.letter_times(sid, s, e, src)
        if lt is None:
            return None
        starts, end = lt
        t0 = starts[a] - (0.02 if a == 0 else 0.0)
        t1 = starts[b] if b < len(src) else end + 0.03
        x = self.audio(sid)[int(t0 * SR): int(t1 * SR)]
        return self.level(x) if len(x) >= SR * 0.04 else None

    @staticmethod
    def join(parts, pad=0.25):
        f = int(0.008 * SR)
        out = parts[0]
        for p in parts[1:]:
            ramp = np.linspace(0, 1, f, dtype=np.float32)
            out = np.concatenate([out[:-f], out[-f:] * (1 - ramp) + p[:f] * ramp, p[f:]])
        silence = np.zeros(int(pad * SR), dtype=np.float32)
        return np.clip(np.concatenate([silence, out, silence]), -1, 1)

    def real(self, word):
        """A real recording of a library word, prepared like a forged one."""
        sid, s, e, _ = max(self.occ[word], key=lambda o: o[3])
        return self.join([self.level(self.audio(sid)[int((s - 0.03) * SR): int((e + 0.04) * SR)])])

    # ---------- candidates ----------
    def sources_for(self, piece, where, limit=5):
        if where == "start": ws = [w for w in self.words if w.startswith(piece)]
        elif where == "end": ws = [w for w in self.words if w.endswith(piece)]
        else: ws = [w for w in self.words if piece in w]
        ws.sort(key=lambda w: (len(w) - len(piece), -len(self.occ[w])))
        return ws[:limit]

    def segmentations(self, target):
        n, segs = len(target), []
        for i in range(2, n - 1):
            segs.append([(target[:i], "start"), (target[i:], "end")])
            for j in range(i + 2, n - 1):
                segs.append([(target[:i], "start"), (target[i:j], "middle"), (target[j:], "end")])
        good = [s for s in segs if all(self.sources_for(p, w, 1) for p, w in s)]
        good.sort(key=lambda s: -sum(len(p) ** 2 for p, _ in s))     # fewer, longer pieces first
        return good[:8]

    def plans(self, target):
        """Ways to build the target, best first: [(piece, where, source word)]. Jev ranks them by sound."""
        segs = self.segmentations(target)
        if not segs:
            return [], False
        cands = {(p, w): self.sources_for(p, w) for seg in segs for p, w in seg}
        pos = {"start": "at the start of", "end": "at the end of", "middle": "in the middle of"}
        qs, keys = {}, {}
        for (p, w), srcs in cands.items():
            for src in srcs:
                k = f"q{len(qs)}"; keys[(p, w, src)] = k
                qs[k] = (f"Does the word '{src}' sound the same as the letters '{p}' {pos[w]} the word '{target}'?" if src == p else
                         f"Do the letters '{p}' {pos[w]} the word '{src}' sound the same as the letters '{p}' {pos[w]} the word '{target}'?")
        conf = jev(qs)
        spelling = [[(p, w, cands[(p, w)][0]) for p, w in seg] for seg in segs]
        if conf is None:
            return spelling[:MAX_CANDIDATES], False
        scored = []
        for seg in segs:
            plan, score = [], 1.0
            for p, w in seg:
                best = max(cands[(p, w)], key=lambda src: conf[keys[(p, w, src)]])
                plan.append((p, w, best)); score *= conf[keys[(p, w, best)]]
            scored.append((score, plan))
        scored.sort(key=lambda z: -z[0])
        out, seen = [], set()
        for plan in [pl for _, pl in scored] + spelling[:1]:          # the spelling pick stays in the running
            if tuple(plan) not in seen:
                seen.add(tuple(plan)); out.append(plan)
        return out[:MAX_CANDIDATES], True

    def build(self, plan):
        parts = []
        for piece, where, src in plan:
            a = 0 if where == "start" else len(src) - len(piece) if where == "end" else src.index(piece)
            x = self.cut(src, a, a + len(piece))
            if x is None:
                return None
            parts.append(x)
        return self.join(parts)

    # ---------- the examination ----------
    def _carrier(self):
        """Two real phrases to put a word between, so it is also heard the way it will be used."""
        rows = self.con.execute(
            "SELECT source_id, idx, w, s, e, a FROM words WHERE source_id NOT LIKE 'fw-%' ORDER BY source_id, idx").fetchall()
        found = []
        for i in range(len(rows) - 2):
            trio = rows[i:i + 3]
            if (len({r[0] for r in trio}) == 1 and trio[2][1] - trio[0][1] == 2 and all(r[5] is not None and r[5] >= 0.9 for r in trio)
                    and all(norm(r[2]) and len(norm(r[2])) >= 3 for r in trio) and trio[2][4] - trio[0][3] < 1.6
                    and not any(ch in r[2] for r in trio for ch in ".,;:!?")):
                x = self.level(self.audio(trio[0][0])[int((trio[0][3] - 0.03) * SR): int((trio[2][4] + 0.04) * SR)])
                found.append(x)
                if len(found) == 2:
                    break
        gap = np.zeros(int(0.12 * SR), dtype=np.float32)
        return (np.concatenate([found[0], gap]), np.concatenate([gap, found[1]])) if len(found) == 2 else (gap, gap)

    @staticmethod
    def _hear(model, x):
        segs, _ = model.transcribe(x, language="en", beam_size=5, condition_on_previous_text=False)
        return " ".join(s.text for s in segs)

    def letters_heard(self, x):
        """What the alignment model hears, letter by letter (a different kind of listener from Whisper)."""
        ids = self.emission(x).argmax(axis=-1)
        out, prev = [], None
        for i in ids:
            if i != prev and i != self.blank:
                out.append(self.id2ch.get(int(i), ""))
            prev = i
        return norm("".join(out).replace("|", ""))

    def examine(self, x, target):
        """Does this audio say `target`? Three listeners; all the evidence is returned."""
        alone = norm(self._hear(self.small, x))
        r = {"alone": alone, "alone_ok": alone == target}
        if not r["alone_ok"]:                      # the cheapest test fails most candidates: stop early
            return {**r, "sentence_ok": False, "second_ok": False, "passed": False, "all_three": False}
        core = x[int(0.25 * SR) - 400: len(x) - int(0.25 * SR) + 400]
        gap = np.zeros(int(0.1 * SR), dtype=np.float32)
        sentence = self._hear(self.small, np.concatenate([self.left, gap, core, gap, self.right]))
        r["sentence"] = sentence.strip()
        r["sentence_ok"] = target in [norm(t) for t in sentence.split()]
        r["base"] = norm(self._hear(self.base, x))
        r["letters"] = self.letters_heard(x)
        r["letters_sim"] = round(sim(r["letters"], target), 2)
        r["second_ok"] = r["base"] == target or r["letters_sim"] >= 0.7
        r["passed"] = bool(r["alone_ok"] and (r["sentence_ok"] or r["second_ok"]))
        r["all_three"] = bool(r["alone_ok"] and r["sentence_ok"] and r["second_ok"])
        return r

    # ---------- forging ----------
    def forge(self, target):
        """Try to build `target`. Returns a record; the audio of the accepted (or best) attempt is in ["audio"]."""
        plans, by_jev = self.plans(target)
        best = None
        for n, plan in enumerate(plans, 1):
            x = self.build(plan)
            if x is None:
                continue
            exam = self.examine(x, target)
            rec = {"word": target, "plan": [{"piece": p, "from": src} for p, _, src in plan], "exam": exam,
                   "passed": exam["passed"], "tried": n, "by_jev": by_jev, "audio": x}
            if exam["passed"]:
                return rec
            if best is None or sim(exam["alone"], target) > sim(best["exam"]["alone"], target):
                best = rec
        return best or {"word": target, "plan": [], "exam": {}, "passed": False, "tried": 0, "by_jev": by_jev, "audio": None}


def write_mp3(path, x):
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "pipe:0",
                    "-c:a", "libmp3lame", "-q:a", "3", str(path)], input=x.astype(np.float32).tobytes(), check=True)


def remove(con, word):
    """Take a forged word out of Remy's library (a failed re-examination, or a person's thumbs-down)."""
    sid = PREFIX + word
    with con:
        con.execute("DELETE FROM sources WHERE id=?", (sid,))
        con.execute("DELETE FROM words WHERE source_id=?", (sid,))
        con.execute("DELETE FROM energy WHERE source_id=?", (sid,))
    (raw / f"{sid}.mp3").unlink(missing_ok=True)


def store(con, rec):
    """Record the attempt; an accepted word also becomes a one-word recording Remy can speak with."""
    word, x = rec["word"], rec.pop("audio")
    if x is not None:
        write_mp3(tried / f"{word}.mp3", x)
    with con:
        con.execute("""INSERT INTO forged(word, plan, exam, passed, tried, by_jev, at) VALUES (?,?,?,?,?,?,datetime('now'))
                       ON CONFLICT(word) DO UPDATE SET plan=excluded.plan, exam=excluded.exam, passed=excluded.passed,
                         tried=excluded.tried, by_jev=excluded.by_jev, at=excluded.at""",
                    (word, json.dumps(rec["plan"]), json.dumps(rec["exam"]), int(rec["passed"]), rec["tried"], int(rec["by_jev"])))
    human = con.execute("SELECT human FROM forged WHERE word=?", (word,)).fetchone()[0]
    if rec["passed"] and human != 0 and x is not None:
        sid = PREFIX + word
        write_mp3(raw / f"{sid}.mp3", x)
        dur = len(x) / SR
        made_of = " + ".join(f"{p['piece']} ({p['from']})" for p in rec["plan"])
        db.save_transcript(con, sid, f"Pieced together: {word}, from {made_of}", LICENSE,
                           [{"w": word, "s": 0.25, "e": round(dur - 0.25, 3), "p": 1.0, "a": 1.0}], origin="forged")
        import embed
        with con:   # nothing to align or embed in a single made word
            con.execute("UPDATE sources SET aligned_by=?, embedded_by=? WHERE id=?", (align.MODEL, embed.MODEL, sid))
    else:
        remove(con, word)


def add(words):
    con = db.connect()
    todo = []
    for w in dict.fromkeys(norm(w) for w in words):
        if len(w) < 4 or len(w) > 18:
            continue
        if con.execute("SELECT 1 FROM words WHERE source_id NOT LIKE 'fw-%' AND lower(w) = ? LIMIT 1", (w,)).fetchone():
            continue                                              # Remy has a real recording
        row = con.execute("SELECT passed, human, at >= datetime('now', ?) FROM forged WHERE word=?", (f"-{RETRY_DAYS} days", w)).fetchone()
        if row and (row[1] == 0 or row[0] == 1 or row[2]):        # thumbs-down, already made, or tried lately
            continue
        todo.append(w)
    if not todo:
        print(json.dumps({"forged": [], "failed": []})); return
    f = Forge(con)
    made, failed = [], []
    for w in todo:
        if w in f.occ:
            continue
        t = time.time()
        rec = f.forge(w)
        store(con, dict(rec))
        (made if rec["passed"] else failed).append(w)
        print(f"forge {w}: {'accepted' if rec['passed'] else 'rejected'} after {rec['tried']} tries in {time.time() - t:.0f}s "
              f"{[(p['piece'], p['from']) for p in rec['plan']]} heard={rec['exam'].get('alone')!r}", file=sys.stderr, flush=True)
    print(json.dumps({"forged": made, "failed": failed}))


def evaluate(n=40):
    """Test the examiner against what can be known for sure, and store the report."""
    con = db.connect()
    f = Forge(con)
    rng = random.Random(7)
    pool = [w for w in f.words if 5 <= len(w) <= 11 and max(o[3] for o in f.occ[w]) >= 0.85]
    real = rng.sample(pool, min(n, len(pool)))
    # impostors: a real recording of a different, similar-looking word, claiming to be the target
    impostors = []
    for t in rng.sample(pool, len(pool)):
        near = [d for d in pool if d != t and d[0] == t[0] and sim(d, t) >= 0.72]
        if near:
            impostors.append((t, max(near, key=lambda d: sim(d, t))))
        if len(impostors) >= n:
            break
    t0 = time.time()
    real_rows = [{"word": w, **f.examine(f.real(w), w)} for w in real]
    imp_rows = [{"target": t, "actually": d, **f.examine(f.real(d), t)} for t, d in impostors]
    def rate(rows, key):
        return round(sum(1 for r in rows if r[key]) / max(1, len(rows)), 3)
    forged = con.execute("SELECT count(*), sum(passed), sum(human = 1), sum(human = 0), sum(passed = 1 AND human = 0) FROM forged").fetchone()
    report = {
        "real_words": {"n": len(real_rows), "pass_rate": rate(real_rows, "passed"), "all_three": rate(real_rows, "all_three"), "alone": rate(real_rows, "alone_ok"),
                       "sentence": rate(real_rows, "sentence_ok"), "second": rate(real_rows, "second_ok"),
                       "failed": [{"word": r["word"], "heard": r["alone"]} for r in real_rows if not r["passed"]][:12]},
        "impostors": {"n": len(imp_rows), "fooled_rate": rate(imp_rows, "passed"), "fooled_all_three": rate(imp_rows, "all_three"), "fooled_alone": rate(imp_rows, "alone_ok"),
                      "fooled": [{"target": r["target"], "actually": r["actually"]} for r in imp_rows if r["passed"]][:12]},
        "forged": {"tried": forged[0] or 0, "accepted": forged[1] or 0, "thumbs_up": forged[2] or 0, "thumbs_down": forged[3] or 0,
                   "accepted_but_thumbs_down": forged[4] or 0},
        "seconds": round(time.time() - t0),
    }
    with con:
        con.execute("INSERT INTO forge_eval(report) VALUES (?)", (json.dumps(report),))
    print(json.dumps(report, indent=1))


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "add":
        add(sys.argv[2:])
    elif len(sys.argv) >= 2 and sys.argv[1] == "eval":
        evaluate(int(sys.argv[2]) if len(sys.argv) > 2 else 40)
    else:
        print(__doc__); sys.exit(2)
