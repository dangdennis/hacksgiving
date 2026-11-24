"""Download the public-domain recordings listed in sources.json into data/raw/."""
import json, pathlib, sys, urllib.parse, urllib.request

root = pathlib.Path(__file__).resolve().parent.parent
out = root / "data" / "raw"
out.mkdir(parents=True, exist_ok=True)
for s in json.loads((root / "corpus" / "sources.json").read_text()):
    dest = out / f"{s['id']}.mp3"
    if dest.exists():
        continue
    url = f"https://archive.org/download/{s['item']}/{urllib.parse.quote(s['file'])}"
    print("fetch", s["id"], url, file=sys.stderr)
    urllib.request.urlretrieve(url, dest)
