"""Load the most common English words into data/remy.db (common_words table),
for the coverage stats. Uses the wordfreq package's frequency list; the list is
loaded on the Sprite rather than committed, because wordfreq's data is CC BY-SA.
Requires: pip install wordfreq
"""
import pathlib, sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import db

N = 3000

con = db.connect()
if con.execute("SELECT count(*) FROM common_words").fetchone()[0] < N:
    from wordfreq import top_n_list
    # alphabetic words only, ranked among themselves (drops "s", "2", "don't" fragments etc.)
    words = [w for w in top_n_list("en", N * 3) if w.isalpha() and len(w) > 1 or w in ("a", "i")][:N]
    with con:
        con.execute("DELETE FROM common_words")
        con.executemany("INSERT INTO common_words(rank, word) VALUES (?, ?)", list(enumerate(words, 1)))
    print(f"loaded {len(words)} common words", file=sys.stderr)
