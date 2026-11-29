# Running Remy

Deploying to a Sprite, invite codes, spending caps, limits and the HTTP API.

## Deploy to a Sprite

Everything is built on the Sprite itself. Your machine only needs the `sprite` CLI and git.

```sh
sprite login
deploy/sprite.sh remy
```

`deploy/sprite.sh` uploads the source tree and runs `deploy/build-on-sprite.sh` on the Sprite. That script:

1. Installs ffmpeg, the .NET 10 SDK, and a Python environment with faster-whisper.
2. Downloads the recordings in `corpus/sources.json`, transcribes them with Whisper, then force-aligns every word with wav2vec2 (`corpus/align.py`). Whisper's own word times can be 100 ms or more off, which cut "supper" to "sup" at its silent "pp". Alignment places every letter in the audio, so a word can't end before its last letter. Both steps skip files that are already done, and the library in `~/remy/data` is kept between deploys.
3. Builds the F# app with `dotnet publish` and runs it as a Sprite service on port 8080.

To add voices, add entries to `corpus/sources.json` (public-domain recordings only) and deploy again.

The Claude API key goes through a Sprites connector, so it never sits on the Sprite. Create an Anthropic connector in the Fly dashboard, then deploy with its gateway URL:

```sh
REMY_ANTHROPIC_BASE_URL=https://api.sprites.dev/v1/gateway/anthropic/<connection_id> \
REMY_TYPESAFE_BASE_URL=https://api.sprites.dev/v1/gateway/typesafe/<connection_id> \
  deploy/sprite.sh remy
```

The Sprite remembers connector URLs (in `~/remy/connectors/`), so later deploys don't need them. To find the connection ID, run `curl -s https://api.sprites.dev/v1/gateway/list` inside the Sprite.

To work on the code inside the Sprite instead, open a shell with `sprite console -s remy`. The source is in `~/remy/src`, and you can re-run `bash ~/remy/src/deploy/build-on-sprite.sh` there.

## Sign-in (invite codes)

Asking Remy spends Claude credits, so it needs an invite code. Each code is an account with a label and its own daily budget. Only a SHA-256 of the code is stored (`accounts` table). Signing in gives a 30-day session: a random token in an HttpOnly, SameSite=Lax, Secure cookie, stored as a hash (`sessions` table). Asking, voice input and conversation history need sign-in; memory and rate limits are per account. Shared replies, the radio, the stats page and "repeat after me" stay public. Sign-in attempts are limited to 10 per 15 minutes per IP.

Manage codes on the Sprite:

```sh
sprite exec -s remy -- sh -c '~/remy/venv/bin/python ~/remy/src/deploy/invites.py create "Hacksgiving judges"'
sprite exec -s remy -- sh -c '~/remy/venv/bin/python ~/remy/src/deploy/invites.py list'
sprite exec -s remy -- sh -c '~/remy/venv/bin/python ~/remy/src/deploy/invites.py revoke <id>'
sprite exec -s remy -- sh -c '~/remy/venv/bin/python ~/remy/src/deploy/invites.py budget <id> <USD|default>'
```

A new code is printed once; copy it then.

## Claude spending caps

Every Claude call, for replies, the learner and the radio, is recorded in the `usage` table with its tokens and an estimated cost at list prices. Before Remy answers, it checks its budgets; when one is used up it says its batteries are flat until tomorrow instead of calling Claude.

| Variable | Default | Budget |
|---|---|---|
| `REMY_DAILY_USD` | 5.00 | The whole app, per day (the Sprite deploy sets it to 20, in `deploy/build-on-sprite.sh`) |
| `REMY_USER_DAILY_USD` | 0.50 | Each account, per day (override per account with `invites.py budget`) |
| `REMY_LEARNER_DAILY_USD` | 1.50 | The learner's share of the daily budget |
| `REMY_RADIO_DAILY_USD` | 1.00 | Remy FM's news and show episodes (about $0.25 each, so about four a day; when it runs out, the last ones keep playing). Call-ins (about $0.08) count against the caller |

The reply loop caches the growing conversation (cached input costs about 5% of normal), which cuts the cost of each step. The stats page shows today's spend against the budget, as totals only; `invites.py list` shows each account's spend. **Also set a monthly spend limit on the API key's workspace in the Claude Console**: it's the hard backstop if everything else failed.

## Limits

Every question costs Claude credits, so the public page is rate limited per visitor (by the client IP the Sprite proxy reports). Override any limit with an environment variable on the service:

| Variable | Default | What it limits |
|---|---|---|
| `REMY_ASK_PER_HOUR` | 10 | Questions per visitor per hour (sliding window) |
| `REMY_ASK_PER_DAY_TOTAL` | 300 | Questions per day across all visitors |
| `REMY_SAY_PER_MINUTE` | 20 | "Repeat after me" requests per visitor per minute |
| `REMY_MAX_MESSAGE_CHARS` | 300 | Length of one message |

Remy also remembers only the last 10 exchanges of a conversation.

## Operations

- **Backups:** Remy copies `remy.db` to `data/backups/remy-YYYY-MM-DD.db` once a day while the Sprite is awake, keeping the last 7. `deploy/sprite.sh` also takes a Sprite checkpoint before every deploy (`sprite checkpoint list -s remy`; roll back with `sprite restore <version> -s remy`).
- **Privacy:** the page explains what's kept (conversations until "Forget me" or 30 idle days, shared replies, usage counts per invite code). Voice recordings are never stored, and logs don't contain questions.
- **Your Claude API key:** use a dedicated key for Remy in its own workspace in the Claude Console, with a monthly spend limit. That limit is the backstop beneath Remy's own daily budgets.

## API

- `POST /api/ask {"message", "session_id"?}`: Remy answers the question in spliced audio.
- `POST /api/say {"message"}`: "repeat after me". Splices the text directly, without Claude.
- `POST /api/transcribe` (body: a recording): voice input. The page records up to 15 seconds with the browser's MediaRecorder; Remy forwards it to `corpus/stt_server.py`, a local Whisper (`base.en`) service on the Sprite that keeps the model loaded (about 1 s per question). Recordings are decoded in memory and never stored.
- `GET /api/history/<session>` and `DELETE /api/history/<session>`: a returning visitor's past exchanges (replayable), and "Forget me". The browser keeps its session id; conversations live in the `conversations` table and are deleted after 30 idle days.
- `/faq.html`: one page answering what Remy is, how it talks and learns, the radio, invite codes and costs, privacy (what is kept, what isn't, who else sees your words), and how it's built. The list of recordings is loaded live from `GET /api/sources`.
- `/radio.html`: Remy's radio. Every recording is a station (`GET /api/stations`, audio from `GET /api/station/<id>` with range requests), spread across 88-108 MHz, playing as if live; Remy FM has three stations of its own (below). Static fills the gaps, and stations fade in as you tune. Tune with the knob, the dial, the mouse wheel or arrow keys, or **with your hand**: MediaPipe hand tracking runs in the browser (the camera image never leaves the device; the model is served from the Sprite). Pinch thumb and index finger to grab the knob and turn your hand: a quarter turn is 4 MHz.
- `POST /api/share {"reply_id", "include_question"}`: save a recent reply and get a link, `/r/<id>`. The share page shows the clips, caption, audio and sources, with link-preview tags. Shared replies, including their MP3, are kept in the `shares` table; the question is saved only if the visitor chooses to include it.
- `GET /api/sources`: the recordings in the library and their licenses.
- `GET /api/learning`: vocabulary size, words being learned, and words recently learned.
- `GET /api/stats`: library size, coverage of common English words, per-reply effort, and new words per learned chapter. Shown on the `/stats.html` page.


## Registration

The first 50 people (`REMY_MAX_USERS`) can make an account with a name and a password on the main page (`POST /api/register`, `Auth.fs`). Passwords are stored as salted PBKDF2-SHA256 hashes. A registered account gets $1 a day; at most 3 accounts a day can be made from one address. Invite codes still work alongside (`deploy/invites.py`), and `invites.py revoke <id>` frees a registered place too.
