"""Manage Remy's invite codes (run on the Sprite).

  python deploy/invites.py create "<label>" [--budget USD]   make a code (shown once)
  python deploy/invites.py list                              accounts, status, spend today
  python deploy/invites.py revoke <id>                       disable a code and sign it out
  python deploy/invites.py budget <id> <USD|default>         change an account's daily budget

On the Sprite:  sprite exec -s remy -- sh -c '~/remy/venv/bin/python ~/remy/src/deploy/invites.py list'
"""
import hashlib, pathlib, secrets, sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "corpus"))
import db

ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"   # no look-alikes


def new_code():
    part = lambda: "".join(secrets.choice(ALPHABET) for _ in range(5))
    return f"remy-{part()}-{part()}-{part()}"   # ~74 bits of entropy


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


def main(argv):
    con = db.connect()
    if len(argv) >= 2 and argv[0] == "create":
        budget = None
        if "--budget" in argv:
            budget = float(argv[argv.index("--budget") + 1])
        code = new_code()
        with con:
            cur = con.execute("INSERT INTO accounts(label, code_hash, daily_budget) VALUES (?,?,?)", (argv[1], sha(code), budget))
        print(f"account {cur.lastrowid} ({argv[1]}): {code}")
        print("Shown once: copy it now. Only its hash is stored.")
    elif argv[:1] == ["list"]:
        has_usage = con.execute("SELECT 1 FROM sqlite_master WHERE name='usage'").fetchone()
        for r in con.execute("SELECT id, label, daily_budget, created_at, revoked_at, last_seen_at FROM accounts ORDER BY id"):
            spent = 0.0
            if has_usage:
                spent = con.execute("SELECT coalesce(sum(cost_usd),0) FROM usage WHERE account_id=? AND at >= date('now')", (r[0],)).fetchone()[0]
            status = "revoked" if r[4] else "active"
            budget = "default" if r[2] is None else f"${r[2]:.2f}"
            print(f"{r[0]:>3}  {status:8} {r[1]:<28} budget {budget:<8} spent today ${spent:.3f}  last seen {r[5] or '-'}")
    elif len(argv) == 2 and argv[0] == "revoke":
        with con:
            con.execute("UPDATE accounts SET revoked_at=datetime('now') WHERE id=?", (int(argv[1]),))
            con.execute("DELETE FROM sessions WHERE account_id=?", (int(argv[1]),))
        print(f"revoked account {argv[1]} and signed it out")
    elif len(argv) == 3 and argv[0] == "budget":
        value = None if argv[2] == "default" else float(argv[2])
        with con:
            con.execute("UPDATE accounts SET daily_budget=? WHERE id=?", (value, int(argv[1])))
        print(f"account {argv[1]} daily budget: {argv[2]}")
    else:
        print(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
