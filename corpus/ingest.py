"""Grow Remy's clip library from LibriVox recordings on the Internet Archive.

  ingest.py search <query>                  find LibriVox audiobooks (JSON list)
  ingest.py sections <item>                 list an audiobook's chapters (JSON list)
  ingest.py add <item> <file> [targets...]  download, transcribe and align one chapter;
                                            reports which target words it contains (JSON)

  ingest.py voa-list <show>                 newest Voice of America Learning English episodes
                                            not yet in the library (shows: words, science,
                                            health, education, arts)
  ingest.py voa-add <show> <mp3 url> [targets...]   the same pipeline for one VOA episode
  ingest.py voa-seed <n>                    add n new VOA episodes, taking the shows in turn
  ingest.py scifi-seed <n>                  add n short stories from LibriVox's science fiction collections

Two sources are accepted. LibriVox (items in the Internet Archive's "librivoxaudio" collection)
releases every recording into the public domain. Voice of America Learning English is modern
speech, read slowly and clearly: material VOA produces itself is in the public domain (credit
VOA), but stories from news agencies are not, so an episode whose page credits the Associated
Press, Reuters or AFP is refused.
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


def learn(con, source_id, title, license, url, mins, targets, **source):
    """Download one recording, transcribe and align it, and report which target words it has."""
    row = con.execute("SELECT aligned_by FROM sources WHERE id=?", (source_id,)).fetchone()
    if row is not None and row[0] is not None:
        raise ValueError("already in the library")
    import transcribe, align
    if row is None:
        before = known_vocabulary(con)
        raw.mkdir(parents=True, exist_ok=True)
        tmp = raw / f"{source_id}.mp3.part"
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=300) as r, open(tmp, "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        tmp.rename(raw / f"{source_id}.mp3")
        n = transcribe.transcribe(transcribe.load_model(), con, source_id, title, license,
                                  origin="learned", minutes=mins, **source)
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
    book = meta["metadata"].get("title") or item
    title = f"{book}: {section.get('title') or file} (LibriVox)"
    url = f"https://archive.org/download/{item}/{urllib.parse.quote(file)}"
    return learn(db.connect(), source_id, title, "Public domain (LibriVox)", url, mins, targets, item=item, file=file)


# ---- Voice of America Learning English ----
VOA_SHOWS = {"words": 987, "science": 1579, "health": 955, "education": 959, "arts": 986}
VOA_AUDIO = "https://voa-audio.voanews.eu/"
AGENCIES = re.compile(r"Associated Press|Reuters|Agence France|\bAFP\b|\bAP\b", re.I)


def get_text(url):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 remy-clip-library/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8", "replace")


def voa_id(url):
    return "voa-" + hashlib.sha1(url.encode()).hexdigest()[:12]


def voa_episodes(show):
    if show not in VOA_SHOWS:
        raise ValueError("unknown show; choose from " + ", ".join(VOA_SHOWS))
    import html
    feed = get_text(f"https://learningenglish.voanews.com/podcast/?zoneId={VOA_SHOWS[show]}")
    out = []
    for item in re.findall(r"<item>(.*?)</item>", feed, re.S):
        pick = lambda tag: (re.search(rf"<{tag}[^>]*>(.*?)</{tag}>", item, re.S) or [None, ""])[1].strip()
        enc = re.search(r'<enclosure[^>]*url="([^"]+)"', item)
        if not enc or not enc.group(1).startswith(VOA_AUDIO):
            continue
        title = re.sub(r"\s+-\s+\w+ \d{1,2}, \d{4}$", "", html.unescape(pick("title")))
        out.append({"url": enc.group(1), "title": title, "minutes": minutes(pick("itunes:duration")), "page": pick("link")})
    return out


def cmd_voa_list(show):
    con = db.connect()
    have = {r[0] for r in con.execute("SELECT id FROM sources WHERE id LIKE 'voa-%'")}
    return [e for e in voa_episodes(show) if voa_id(e["url"]) not in have and (e["minutes"] or 0) <= MAX_MINUTES][:40]


def cmd_voa_add(show, url, targets):
    ep = next((e for e in voa_episodes(show) if e["url"] == url), None)
    if ep is None:
        raise ValueError("no such episode in that show's feed")
    if ep["minutes"] is not None and ep["minutes"] > MAX_MINUTES:
        raise ValueError("episode is too long")
    # only what VOA produced itself is public domain: refuse a story that credits a news agency
    page = re.sub(r"<script.*?</script>|<style.*?</style>", " ", get_text(ep["page"]), flags=re.S)
    body = re.sub(r"<[^>]+>", " ", page)
    story = body[body.find(ep["title"][:30]):] if ep["title"][:30] in body else body
    story = story.split("Copyright Statement")[0]
    if AGENCIES.search(story):
        raise ValueError("this story credits a news agency, so it is not public domain")
    title = f"{ep['title']} (VOA Learning English)"
    return learn(db.connect(), voa_id(url), title, "Public domain (Voice of America)", url, ep["minutes"], targets,
                 item="voa:" + show, file=url)


def cmd_voa_seed(n):
    """Add up to n new episodes, taking the shows in turn; episodes that are refused are skipped."""
    lists = {show: cmd_voa_list(show) for show in VOA_SHOWS}
    added, skipped = [], []
    while len(added) < n and any(lists.values()):
        for show in VOA_SHOWS:
            if len(added) >= n or not lists[show]:
                continue
            ep = lists[show].pop(0)
            try:
                r = cmd_voa_add(show, ep["url"], [])
                added.append({"title": r["title"], "words": r["words"], "new_words": r["new_word_count"]})
                print(f"voa + {r['title']}: {r['words']} words, {r['new_word_count']} new", file=sys.stderr, flush=True)
            except Exception as e:
                skipped.append({"title": ep["title"], "why": str(e)})
                print(f"voa - {ep['title']}: {e}", file=sys.stderr, flush=True)
    return {"added": added, "skipped": skipped}


def cmd_scifi_seed(n):
    """Add up to n stories (6 to 30 minutes each) from LibriVox's "Short Science Fiction Collection" volumes,
    one from each volume in turn, skipping what the library already has."""
    con = db.connect()
    have = {(r[0], r[1]) for r in con.execute("SELECT item, file FROM sources WHERE item IS NOT NULL")}
    url = "https://archive.org/advancedsearch.php?" + urllib.parse.urlencode(
        {"q": 'collection:librivoxaudio AND title:("short science fiction collection")', "fl[]": ["identifier"],
         "rows": 40, "sort[]": "downloads desc", "output": "json"}, doseq=True)
    items = [d["identifier"] for d in get_json(url)["response"]["docs"]]
    queues = {}
    for item in items[:14]:
        try:
            secs = cmd_sections(item)["sections"]
        except Exception:
            continue
        queues[item] = [x for x in secs if x["minutes"] and 6 <= x["minutes"] <= 30 and (item, x["file"]) not in have]
    added, skipped = [], []
    while len(added) < n and any(queues.values()):
        for item in list(queues):
            if len(added) >= n or not queues[item]:
                continue
            sec = queues[item].pop(0)
            try:
                r = cmd_add(item, sec["file"], [])
                added.append({"title": r["title"], "words": r["words"], "new_words": r["new_word_count"]})
                print(f"scifi + {r['title']}: {r['words']} words, {r['new_word_count']} new", file=sys.stderr, flush=True)
            except Exception as e:
                skipped.append({"title": sec["title"], "why": str(e)})
                print(f"scifi - {sec['title']}: {e}", file=sys.stderr, flush=True)
    return {"added": added, "skipped": skipped}


def main(argv):
    try:
        if len(argv) >= 2 and argv[0] == "search":
            out = cmd_search(" ".join(argv[1:]))
        elif len(argv) == 2 and argv[0] == "sections":
            out = cmd_sections(argv[1])
        elif len(argv) >= 3 and argv[0] == "add":
            out = cmd_add(argv[1], argv[2], argv[3:])
        elif len(argv) == 2 and argv[0] == "voa-list":
            out = cmd_voa_list(argv[1])
        elif len(argv) >= 3 and argv[0] == "voa-add":
            out = cmd_voa_add(argv[1], argv[2], argv[3:])
        elif len(argv) == 2 and argv[0] == "voa-seed":
            out = cmd_voa_seed(int(argv[1]))
        elif len(argv) == 2 and argv[0] == "scifi-seed":
            out = cmd_scifi_seed(int(argv[1]))
        else:
            out = {"error": __doc__}
    except Exception as e:  # report to the caller (the learner agent) instead of crashing
        out = {"error": f"{type(e).__name__}: {e}"}
    print(json.dumps(out))


if __name__ == "__main__":
    main(sys.argv[1:])
