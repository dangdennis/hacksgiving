"""Remy's clip library database: data/remy.db (SQLite, WAL mode).

Shared by the Python corpus tools and the F# app. Audio stays as files in
data/raw/<source_id>.mp3; everything else lives here.

  python corpus/db.py migrate   import legacy data/words/*.json, *.energy and
                                data/wishlist.json / data/learned.json (idempotent)
"""
import array, json, pathlib, sqlite3, sys, time

root = pathlib.Path(__file__).resolve().parent.parent
DB_PATH = root / "data" / "remy.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS sources (
  id         TEXT PRIMARY KEY,           -- also the mp3 name: data/raw/<id>.mp3
  title      TEXT NOT NULL,
  license    TEXT NOT NULL,
  origin     TEXT NOT NULL DEFAULT 'seed',  -- 'seed' (corpus/sources.json) or 'learned'
  item       TEXT,                       -- Internet Archive item, for learned chapters
  file       TEXT,
  minutes    REAL,
  aligned_by TEXT,                       -- forced-alignment model, NULL if not aligned yet
  added_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS words (
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  idx       INTEGER NOT NULL,            -- position in the recording
  w         TEXT NOT NULL,               -- word as transcribed, with punctuation
  s REAL NOT NULL, e REAL NOT NULL,      -- start/end seconds (aligned when aligned_by is set)
  p REAL NOT NULL,                       -- Whisper's confidence
  ws REAL, we REAL,                      -- Whisper's original start/end
  a REAL NOT NULL DEFAULT -1,            -- alignment score 0-1, -1 if not aligned
  PRIMARY KEY (source_id, idx)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS energy (
  source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  frames    BLOB NOT NULL                -- float32 little-endian RMS per 10 ms
);
CREATE TABLE IF NOT EXISTS wishes (
  word         TEXT PRIMARY KEY,
  asked        INTEGER NOT NULL DEFAULT 1,
  tries        INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'wanted',   -- wanted | learning | learned | gave_up
  learned_from TEXT,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ingests (
  source_id      TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  targets        TEXT NOT NULL,          -- JSON list of words the learner was looking for
  found          TEXT NOT NULL,          -- JSON list of those it found
  new_word_count INTEGER NOT NULL,
  at             TEXT NOT NULL DEFAULT (datetime('now')),
  kind           TEXT NOT NULL DEFAULT 'wish'   -- 'wish' (words people asked for) or 'proactive' (coverage)
);
CREATE TABLE IF NOT EXISTS proactive_tries (   -- common words proactive learning looked for and didn't find
  word       TEXT PRIMARY KEY,
  tries      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS common_words (    -- most frequent English words, for coverage stats
  rank INTEGER PRIMARY KEY,               -- 1 = most common
  word TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS replies (          -- how hard Claude worked per reply (no question text stored)
  id            INTEGER PRIMARY KEY,
  at            TEXT NOT NULL DEFAULT (datetime('now')),
  outcome       TEXT NOT NULL,            -- spoke | refusal | error | step_limit
  steps         INTEGER NOT NULL,         -- Claude calls in the reply's tool loop
  cover_calls   INTEGER NOT NULL,         -- cover_text calls (each one a rewording attempt)
  missing_first INTEGER,                  -- missing words on the first cover_text call
  missing_total INTEGER NOT NULL,         -- distinct missing words across all attempts
  clips         INTEGER NOT NULL,
  single_clips  INTEGER NOT NULL,         -- clips of one word
  seconds       REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (           -- replies a visitor chose to share, at /r/<id>
  id         TEXT PRIMARY KEY,           -- short random id
  question   TEXT,                       -- only if the visitor chose to include it
  caption    TEXT NOT NULL,
  clips      TEXT NOT NULL,              -- JSON: [{text, source}]
  audio      BLOB NOT NULL,              -- the MP3
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS conversations (    -- Remy's memory of each visitor (deleted on "Forget me" or after 30 idle days)
  session_id TEXT NOT NULL,
  turn       INTEGER NOT NULL,
  question   TEXT NOT NULL,
  caption    TEXT NOT NULL,
  clips      TEXT NOT NULL,                -- JSON list of clip ids, e.g. ["oz02:811-812"]
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (session_id, turn)
);
CREATE TABLE IF NOT EXISTS accounts (          -- invite codes: each code is an account
  id           INTEGER PRIMARY KEY,
  label        TEXT NOT NULL,              -- who it's for, e.g. "Hacksgiving judges"
  code_hash    TEXT NOT NULL UNIQUE,       -- SHA-256 of the code; the code itself is never stored
  daily_budget REAL,                       -- USD per day; NULL = the default (REMY_USER_DAILY_USD)
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at   TEXT,
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (          -- signed-in browsers
  token_hash TEXT PRIMARY KEY,             -- SHA-256 of the cookie value
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (             -- every Claude call, for budgets
  id                 INTEGER PRIMARY KEY,
  at                 TEXT NOT NULL DEFAULT (datetime('now')),
  account_id         INTEGER,              -- NULL for the learner
  kind               TEXT NOT NULL,        -- 'reply' | 'learner'
  model              TEXT NOT NULL,
  input_tokens       INTEGER NOT NULL,
  output_tokens      INTEGER NOT NULL,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd           REAL NOT NULL         -- estimate at list prices
);
CREATE INDEX IF NOT EXISTS usage_at ON usage(at);
CREATE TABLE IF NOT EXISTS wish_askers (      -- who wished for which words (their robot shows what they taught Remy)
  word       TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (word, account_id)
);
CREATE TABLE IF NOT EXISTS phrases (          -- natural phrases with meaning vectors (corpus/embed.py)
  id        INTEGER PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  first     INTEGER NOT NULL,              -- word range in the recording
  last      INTEGER NOT NULL,
  text      TEXT NOT NULL,
  vec       BLOB NOT NULL                  -- float32 x 384, unit length
);
CREATE INDEX IF NOT EXISTS phrases_source ON phrases(source_id);
CREATE TABLE IF NOT EXISTS broadcasts (        -- Remy FM's news bulletins and show episodes (src/Remy/Radio.fs)
  id        TEXT PRIMARY KEY,
  kind      TEXT NOT NULL,                      -- 'news' or 'show'
  made_at   TEXT NOT NULL DEFAULT (datetime('now')),
  title     TEXT NOT NULL,
  lines     TEXT NOT NULL,                      -- JSON: who says what, and when
  timeline  TEXT NOT NULL,                      -- JSON: what plays when, for the robots
  mp3       BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS forged (             -- words built from pieces of other words (corpus/forge.py)
  word      TEXT PRIMARY KEY,
  plan      TEXT NOT NULL,                      -- JSON: [{"piece", "from"}]
  exam      TEXT NOT NULL,                      -- JSON: what each listener heard
  passed    INTEGER NOT NULL,                   -- 1 = accepted by the examination
  tried     INTEGER NOT NULL DEFAULT 0,         -- candidates examined
  by_jev    INTEGER NOT NULL DEFAULT 0,         -- 1 = TypeSafe AI ranked the pieces
  human     INTEGER,                            -- a person's verdict on the review page: 1 good, 0 bad
  at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS forge_eval (         -- reports from `forge.py eval`: is the examiner itself right?
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL DEFAULT (datetime('now')),
  report    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS learned_words (
  word      TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  at        TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (word, source_id)
);
"""


def connect(path=DB_PATH):
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path, timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA foreign_keys=ON")
    con.execute("PRAGMA busy_timeout=30000")
    con.executescript(SCHEMA)
    # columns added after the first release
    if "embedded_by" not in {r[1] for r in con.execute("PRAGMA table_info(sources)")}:
        con.execute("ALTER TABLE sources ADD COLUMN embedded_by TEXT")   # phrase-embedding model
    if "kind" not in {r[1] for r in con.execute("PRAGMA table_info(ingests)")}:
        con.execute("ALTER TABLE ingests ADD COLUMN kind TEXT NOT NULL DEFAULT 'wish'")
    if "image" not in {r[1] for r in con.execute("PRAGMA table_info(shares)")}:
        con.execute("ALTER TABLE shares ADD COLUMN image BLOB")     # JPEG card for link previews, made in the sharer's browser
    if "timeline" not in {r[1] for r in con.execute("PRAGMA table_info(shares)")}:
        con.execute("ALTER TABLE shares ADD COLUMN timeline TEXT")   # JSON: what plays when, for the robot
    for table in ("conversations", "shares"):   # Remy's mood for the reply (JSON, from TypeSafe AI)
        if "mood" not in {r[1] for r in con.execute(f"PRAGMA table_info({table})")}:
            con.execute(f"ALTER TABLE {table} ADD COLUMN mood TEXT")
    if "account_id" not in {r[1] for r in con.execute("PRAGMA table_info(conversations)")}:
        con.execute("ALTER TABLE conversations ADD COLUMN account_id INTEGER")
    return con


def has_source(con, source_id):
    return con.execute("SELECT 1 FROM sources WHERE id=?", (source_id,)).fetchone() is not None


def save_transcript(con, source_id, title, license, words, origin="seed", item=None, file=None, minutes=None):
    """Insert a freshly transcribed recording. words: [{"w","s","e","p"}]."""
    with con:
        con.execute("DELETE FROM sources WHERE id=?", (source_id,))
        con.execute("INSERT INTO sources(id,title,license,origin,item,file,minutes) VALUES (?,?,?,?,?,?,?)",
                    (source_id, title, license, origin, item, file, minutes))
        con.executemany(
            "INSERT INTO words(source_id,idx,w,s,e,p,ws,we,a) VALUES (?,?,?,?,?,?,?,?,?)",
            [(source_id, i, w["w"], w["s"], w["e"], w["p"], w.get("ws", w["s"]), w.get("we", w["e"]), w.get("a", -1))
             for i, w in enumerate(words)])


def load_words(con, source_id):
    rows = con.execute("SELECT w,s,e,p,ws,we,a FROM words WHERE source_id=? ORDER BY idx", (source_id,))
    return [dict(zip(("w", "s", "e", "p", "ws", "we", "a"), r)) for r in rows]


def save_alignment(con, source_id, words, model):
    with con:
        con.executemany("UPDATE words SET s=?, e=?, a=? WHERE source_id=? AND idx=?",
                        [(w["s"], w["e"], w["a"], source_id, i) for i, w in enumerate(words)])
        con.execute("UPDATE sources SET aligned_by=? WHERE id=?", (model, source_id))


def migrate(con):
    """Import the JSON files earlier versions wrote. Safe to run repeatedly."""
    words_dir = root / "data" / "words"
    imported = 0
    for p in sorted(words_dir.glob("*.json")) if words_dir.exists() else []:
        d = json.loads(p.read_text())
        if has_source(con, d["id"]):
            continue
        save_transcript(con, d["id"], d["title"], d["license"], d["words"],
                        origin="learned" if d["id"].startswith("lv-") else "seed")
        if d.get("aligned"):
            with con:
                con.execute("UPDATE sources SET aligned_by=? WHERE id=?", (d["aligned"], d["id"]))
        e = p.with_suffix(".energy")
        if e.exists():
            with con:
                con.execute("INSERT OR REPLACE INTO energy VALUES (?,?)", (d["id"], e.read_bytes()))
        imported += 1
    wl = root / "data" / "wishlist.json"
    if wl.exists():
        with con:
            for w in json.loads(wl.read_text()):
                con.execute("INSERT OR IGNORE INTO wishes(word,asked,tries,status,learned_from) VALUES (?,?,?,?,?)",
                            (w["Word"], w["Count"], w["Tries"], w["Status"], w.get("LearnedFrom")))
    ll = root / "data" / "learned.json"
    if ll.exists():
        with con:
            for r in json.loads(ll.read_text()):
                if has_source(con, r["id"]):
                    con.execute("UPDATE sources SET item=?, file=?, minutes=? WHERE id=?",
                                (r.get("item"), r.get("file"), r.get("minutes"), r["id"]))
                    con.execute("INSERT OR IGNORE INTO ingests(source_id,targets,found,new_word_count) VALUES (?,?,?,?)",
                                (r["id"], json.dumps(r.get("found", []) + r.get("not_found", [])),
                                 json.dumps(r.get("found", [])), r.get("new_word_count", 0)))
                    for w in r.get("found", []):
                        con.execute("INSERT OR IGNORE INTO learned_words(word,source_id) VALUES (?,?)", (w, r["id"]))
    # Move the imported files aside so nothing reads stale copies.
    legacy = root / "data" / "legacy"
    for f in [*(words_dir.glob("*.json") if words_dir.exists() else []), *(words_dir.glob("*.energy") if words_dir.exists() else []), wl, ll]:
        if f.exists():
            legacy.mkdir(parents=True, exist_ok=True)
            f.rename(legacy / f.name)
    if words_dir.exists() and not any(words_dir.iterdir()):
        words_dir.rmdir()
    return imported


if __name__ == "__main__":
    if sys.argv[1:] == ["migrate"]:
        con = connect()
        n = migrate(con)
        total = con.execute("SELECT count(*), (SELECT count(*) FROM words) FROM sources").fetchone()
        print(f"imported {n} recording(s); database has {total[0]} recordings, {total[1]} words", file=sys.stderr)
    else:
        print(__doc__, file=sys.stderr)
