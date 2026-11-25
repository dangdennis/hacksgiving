"""Grow Remy's clip library from LibriVox recordings on the Internet Archive.

  ingest.py search <query>                  find LibriVox audiobooks (JSON list)
  ingest.py sections <item>                 list an audiobook's chapters (JSON list)
  ingest.py add <item> <file> [targets...]  download, transcribe and align one chapter;
                                            reports which target words it contains (JSON)

Only items in the Internet Archive's "librivoxaudio" collection are accepted:
LibriVox releases every recording into the public domain.
Every command prints one JSON object or list on stdout; errors are {"error": ...}.
"""
import hashlib, json, os, pathlib, re, sys, urllib.parse, urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import db

root = pathlib.Path(__file__).resolve().parent.parent
raw = root / "data" / "raw"
MAX_MINUTES = float(os.environ.get("REMY_LEARN_MAX_SECTION_MINUTES", "35"))
UA = {"User-Agent": "remy-clip-library/1.0"}


def get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return json.load(r)


def tokenize(text):
    """Same normalisation as Corpus.tokenize in F#."""
    text = re.sub(r"[^a-z0-9']+", " ", text.lower().replace("’", "'"))
    return [t.strip("'") for t in text.split() if t.strip("'")]


def minutes(length):
    """Archive.org lengths are seconds ('435.33') or 'mm:ss' / 'hh:mm:ss'."""
    if not length:
        return None
    try:
        if ":" in str(length):
            parts = [float(p) for p in str(length).split(":")]
            sec = sum(p * 60 ** i for i, p in enumerate(reversed(parts)))
        else:
            sec = float(length)
        return round(sec / 60, 1)
    except ValueError:
        return None


def librivox_metadata(item):
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,100}", item):
        raise ValueError("bad item identifier")
    meta = get_json(f"https://archive.org/metadata/{item}")
    collections = meta.get("metadata", {}).get("collection", [])
    if isinstance(collections, str):
        collections = [collections]
    if "librivoxaudio" not in collections:
        raise ValueError("not a LibriVox recording (only public-domain LibriVox audio is allowed)")
    return meta


def mp3_sections(meta):
    files = [f for f in meta.get("files", []) if f.get("name", "").endswith(".mp3")
             and "_64kb" not in f["name"] and f.get("source") == "original"]
    if not files:  # some items only list derived mp3s
        files = [f for f in meta.get("files", []) if f.get("name", "").endswith(".mp3") and "_64kb" not in f["name"]]
    return sorted(files, key=lambda f: f["name"])


def cmd_search(query):
    q = f"collection:librivoxaudio AND ({query})"
    url = "https://archive.org/advancedsearch.php?" + urllib.parse.urlencode(
        {"q": q, "fl[]": ["identifier", "title", "creator"], "rows": 10, "sort[]": "downloads desc", "output": "json"},
        doseq=True)
    docs = get_json(url)["response"]["docs"]
    return [{"item": d["identifier"], "title": d.get("title"), "author": d.get("creator")} for d in docs]


def cmd_sections(item):
    meta = librivox_metadata(item)
    secs = mp3_sections(meta)
    return {
        "item": item,
        "title": meta["metadata"].get("title"),
        "sections": [{"file": f["name"], "title": f.get("title") or f["name"], "minutes": minutes(f.get("length"))}
                     for f in secs[:80]],
        "truncated": len(secs) > 80,
    }


def known_vocabulary(con, excluding=None):
    vocab = set()
    for (w,) in con.execute("SELECT DISTINCT lower(w) FROM words WHERE source_id IS NOT ?", (excluding,)):
        vocab.update(tokenize(w))
    return vocab


def cmd_add(item, file, targets):
    meta = librivox_metadata(item)
    section = next((f for f in mp3_sections(meta) if f["name"] == file), None)
    if section is None:
        raise ValueError("no such mp3 in that item")
    mins = minutes(section.get("length"))
    if mins is not None and mins > MAX_MINUTES:
        raise ValueError(f"section is {mins} min; the limit is {MAX_MINUTES:g} min. Pick a shorter one.")
    slug = re.sub(r"[^A-Za-z0-9-]+", "-", item)[:40].strip("-")
    source_id = f"lv-{slug}-{hashlib.sha1(file.encode()).hexdigest()[:6]}"
    con = db.connect()
    row = con.execute("SELECT aligned_by FROM sources WHERE id=?", (source_id,)).fetchone()
    if row is not None and row[0] is not None:
        raise ValueError("already in the library")
    book = meta["metadata"].get("title") or item
    title = f"{book}: {section.get('title') or file} (LibriVox)"

    import transcribe, align
    if row is None:
        before = known_vocabulary(con)
        raw.mkdir(parents=True, exist_ok=True)
        url = f"https://archive.org/download/{item}/{urllib.parse.quote(file)}"
        tmp = raw / f"{source_id}.mp3.part"
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=300) as r, open(tmp, "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        tmp.rename(raw / f"{source_id}.mp3")
        n = transcribe.transcribe(transcribe.load_model(), con, source_id, title, "Public domain (LibriVox)",
                                  origin="learned", item=item, file=file, minutes=mins)
    else:
        # an earlier attempt was interrupted after transcribing: just finish aligning
        n = con.execute("SELECT count(*) FROM words WHERE source_id=?", (source_id,)).fetchone()[0]
        before = known_vocabulary(con, excluding=source_id)
    model, processor = align.load_model()
    align.align_source(con, source_id, model, processor)
    import embed
    embed.embed_source(con, source_id)

    heard = {t for w in db.load_words(con, source_id) for t in tokenize(w["w"])}
    targets = [t for t in tokenize(" ".join(targets)) if t]
    found = [t for t in targets if t in heard]
    new = sorted(heard - before)
    with con:
        con.execute("INSERT OR REPLACE INTO ingests(source_id,targets,found,new_word_count,kind) VALUES (?,?,?,?,?)",
                    (source_id, json.dumps(targets), json.dumps(found), len(new), os.environ.get("REMY_INGEST_KIND", "wish")))
        con.executemany("INSERT OR IGNORE INTO learned_words(word,source_id) VALUES (?,?)", [(w, source_id) for w in found])
    return {"id": source_id, "title": title, "minutes": mins, "words": n,
            "found": found, "not_found": [t for t in targets if t not in heard],
            "new_word_count": len(new), "new_words_sample": new[:40]}


def main(argv):
    try:
        if len(argv) >= 2 and argv[0] == "search":
            out = cmd_search(" ".join(argv[1:]))
        elif len(argv) == 2 and argv[0] == "sections":
            out = cmd_sections(argv[1])
        elif len(argv) >= 3 and argv[0] == "add":
            out = cmd_add(argv[1], argv[2], argv[3:])
        else:
            out = {"error": __doc__}
    except Exception as e:  # report to the caller (the learner agent) instead of crashing
        out = {"error": f"{type(e).__name__}: {e}"}
    print(json.dumps(out))


if __name__ == "__main__":
    main(sys.argv[1:])
