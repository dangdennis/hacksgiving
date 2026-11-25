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

root = pathlib.Path(__file__).resolve().parent.parent
raw, words_dir = root / "data" / "raw", root / "data" / "words"
learned_log = root / "data" / "learned.json"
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


def known_vocabulary():
    vocab = set()
    for p in words_dir.glob("*.json"):
        try:
            for w in json.loads(p.read_text())["words"]:
                vocab.update(tokenize(w["w"]))
        except (ValueError, KeyError):
            pass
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
    if (words_dir / f"{source_id}.json").exists():
        raise ValueError("already in the library")
    book = meta["metadata"].get("title") or item
    title = f"{book}: {section.get('title') or file} (LibriVox)"

    before = known_vocabulary()
    raw.mkdir(parents=True, exist_ok=True)
    url = f"https://archive.org/download/{item}/{urllib.parse.quote(file)}"
    tmp = raw / f"{source_id}.mp3.part"
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=300) as r, open(tmp, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    tmp.rename(raw / f"{source_id}.mp3")

    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
    import transcribe, align
    n = transcribe.transcribe(transcribe.load_model(), source_id, title, "Public domain (LibriVox)")
    model, processor = align.load_model()
    align.align_source(words_dir / f"{source_id}.json", model, processor)

    words = json.loads((words_dir / f"{source_id}.json").read_text())["words"]
    heard = {t for w in words for t in tokenize(w["w"])}
    targets = [t for t in (tokenize(" ".join(targets))) if t]
    new = sorted(heard - before)
    result = {"id": source_id, "title": title, "minutes": mins, "words": n,
              "found": [t for t in targets if t in heard], "not_found": [t for t in targets if t not in heard],
              "new_word_count": len(new), "new_words_sample": new[:40]}
    log = json.loads(learned_log.read_text()) if learned_log.exists() else []
    log.append({**result, "item": item, "file": file})
    learned_log.write_text(json.dumps(log, indent=1))
    return result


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
