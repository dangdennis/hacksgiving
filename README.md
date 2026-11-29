# Remy 📻🤖

Remy is a small robot whose voice box is broken. It can't speak on its own, so it answers you by splicing together snippets of old public-domain recordings (audiobooks, fireside chats and NASA mission audio), with bursts of radio static in between.

Built for [Fly.io Hacksgiving](https://fly.io/hacksgiving/). It's written in F# and runs on a Sprite.

## How it works

1. **The clip library.** `corpus/fetch.py` downloads the recordings listed in `corpus/sources.json` from the Internet Archive. `corpus/transcribe.py` transcribes them with Whisper (faster-whisper), keeping a timestamp for every word. Any run of consecutive words in one recording is a usable clip.

   Everything except the audio lives in one SQLite database, `data/remy.db` (schema in `corpus/db.py`): recordings, every word with its timestamps and scores, each recording's loudness, the wishlist, and the chapters Remy has learned. The Python corpus tools and the F# app share it, in WAL mode, so the learner can write while Remy serves. The MP3s stay in `data/raw/`, because ffmpeg cuts from files.
2. **Claude writes the reply.** Claude decides what Remy wants to say, but it can only say it with words that were really recorded. It searches the library with two tools until the reply works with what exists:
   - `cover_text` splits a sentence into the longest phrases the library has, and lists the words it doesn't have. It takes up to four alternative wordings at once, and `find_meaning` up to four ideas, so Claude can compare several drafts in one round trip instead of one per trip: each trip costs about 2.7 seconds, and most of a reply's wait is those trips.
   - `find_phrase` lists every recording of an exact phrase, so Claude can choose between voices.

   The final answer is structured output: what Remy meant, plus the clip ids in playback order.
3. **Splicing.** `Render.fs` uses ffmpeg to cut each clip, level it, put Remy's own sounds between clips, give the whole thing a radio-like EQ, and encode it as MP3. The sounds are original, synthesised by ffmpeg (no sound files). Each gap between phrases is a small layered *gesture*: 2-4 layers offset in time and mixed, then shaped. Organic gestures use FM "voices" with wandering pitch and vibrato, formant filtering and metallic resonance; digital ones use bit-crushing, stuttering gates, ring modulation and stepped pitch. The gestures are transform (servo glide, ratchet, clunk), warble (two detuned FM voices), glitch (data chatter and a ring-modulated stutter), hydraulic (clunk, hiss, servo) and scan (stepped sweep over static); about 60% of gaps get one, the rest plain static or a short pause, plus boot-up or tune to open and power-down or wind-down to close. Every parameter is seeded from the reply's clips, so a replayed or shared reply sounds the same while different replies differ, and the gestures sit well below the speech. With `REMY_DEV=1`, `GET /api/dev/sounds?variant=N` plays every gesture once (`N` picks the seeds), and `REMY_DUMP_FFMPEG=<file>` writes each ffmpeg command line to a file for debugging.

| File | What it does |
|---|---|
| `src/Remy/Corpus.fs` | Word index, phrase search, greedy longest-phrase cover |
| `src/Remy/Agent.fs` | Claude tool-use loop (official Anthropic .NET SDK, called from F#) |
| `src/Remy/Render.fs` | ffmpeg splicing |
| `src/Remy/Program.fs` | ASP.NET Core endpoints |
| `src/Remy/wwwroot/index.html` | Web UI |
| `src/Remy/wwwroot/remy.css` | The look every page shares: colours, type, the top bar, and the stage's fade-in |

### What Remy can find out

Besides the clip library, Remy's Claude has a set of world tools (`World.fs`), so it can answer questions about the present and about you. It calls them first, several at once when useful, then words the answer:

| Tool | What it does | How |
|---|---|---|
| `look_up` | Anything current or checkable on the web | A small separate Claude call with Anthropic's web search and web fetch tools (at most two searches and one page), returning a 90-word summary with sources |
| `get_weather` | Now and the next three days, for a named place | Open-Meteo (no key) |
| `get_time` | The date and time, in UTC or a named place | Open-Meteo's time zone for the place |
| `wikipedia` | The opening summary of the best-matching article | Wikipedia's search and summary APIs |
| `get_headlines` | Today's headlines | The feeds Remy FM's news uses |
| `calculate` | Exact arithmetic | Digits and operators only |
| `remember` | A short note about the listener, per account (up to 30) | The `notes` table; "Forget me" deletes them |
| `about_library` | Which recordings Remy speaks with | The loaded library |

Every question also carries a short context for Claude (the date and time, and the notes kept about this listener), so "the weather" works once Remy knows where you live. Tools Claude asks for in one turn run at the same time. Old recordings can't say "41°F in Manhattan", so Claude says the gist in plain old words and puts the exact figures in a `facts` line, shown under the spoken words. A web search costs a cent plus the tokens it reads, and counts against the same budgets (`Usage.fs`). The radio hosts don't get these tools.

More is possible through Sprites connectors (Slack, Notion, Linear, GitHub and others), each of which needs connecting in your Sprites account first.

### The word forge

When Claude wants a word no recording has, Remy builds it from pieces of words it does have (`corpus/forge.py`, run in the background by `Forge.fs`), and uses it only if it passes an examination.

- **Building.** "internet" becomes "inter" (from "internal") + "net" (from "sunbonnet"). The first piece must start a library word and the last must end one. The letters are located in the audio by the forced-alignment model, cut, levelled and cross-faded. Spelling is a poor guide to sound ("ers" in "hers" is not the "ers" in "brewers"), so TypeSafe AI's Jev rates every candidate piece by sound in one call (about 0.3 s), and the best-rated combinations are tried first, up to six.
- **Examining.** Whisper small.en must hear the word on its own and write exactly the target. Then at least one more check must agree: Whisper hears it between two real phrases, or a second listener agrees (Whisper base.en, or the letters a wav2vec2 model hears are 70% the target's). The first candidate to pass becomes a one-word recording (`fw-<word>`); a word that fails stays unsaid and isn't retried for a week.
- **Testing the examiner.** `forge.py eval` checks it against what can be known: real recorded words should pass, and impostors (a real recording of a similar word posing as the target) must fail. Latest run: 72.5% of 40 real words passed, and 2 of 40 impostors got through ("steal" as "steel", which sounds the same, and "presents" as "present"). Requiring all three checks let no impostor through but turned away about half of real words.
- **Your ear.** `/words.html` lists every attempt with a play button, what each listener heard, and thumbs up or down. A thumbs-down removes the word at once, and the page counts how often the examination agreed with you.

In a 38-word experiment, the spelling rule alone was heard correctly for 16 words, Jev-chosen pieces for 19, and trying several candidates and keeping the one Whisper hears best for 28. A forged word takes roughly 6 to 30 seconds, so it is ready for the next reply, not the current one. Claude is told a clip is pieced together, and the library prefers a real recording as soon as Remy learns one.

### Talking to Remy

The main page (`wwwroot/index.html`) is voice-first, on one dark stage: Remy, the line it spoke, and one glowing orb.

1. **Tap the orb.** The browser records your voice; Remy leans in, its ears tilt forward, and its eyes and glowing parts follow your loudness. The orb (a canvas of drifting lobes in Remy's own colours) swells with your voice.
2. **Tap it again when you're done** (it stops by itself after 15 seconds). Whisper transcribes the recording on the Sprite.
3. **Remy thinks.** Its eyes or dial needle sweep and every reel or gear turns, and the live steps appear above the line.
4. **Remy speaks.** The reply plays by itself. The words Remy really said are set large in a serif face, and each clip lights up as it's spoken. Tap the orb to stop; "Play again" and "Share" sit below.

Every reply plays through one audio element, which the first tap unlocks with a moment of silence: browsers only start audio from a tap, and the reply arrives many seconds later. The keyboard button opens a text box, and the speech-bubble button opens the conversation so far, with "How Remy made this" for each reply. If the microphone is blocked or missing, the page falls back to typing. While Remy thinks there is no dead air: the page plays soft static sweeping across the band with faint chirps (made in the browser with Web Audio), as if Remy were tuning its dial. The page background matches the 3D scene's, so Remy stands in the page rather than in a panel. The radio, library, FAQ and shared-reply pages share that look (`remy.css`): the same dark stage, serif headings and top bar. A robot fades in once its first frame is drawn, and switching bodies cross-fades. Shared replies (`/r/<id>`) show the sharer's robot on the same stage, with one round play button and the spoken line lighting up phrase by phrase. **Link previews carry a picture:** when you press Share, your browser draws a 1200x630 card (your robot as it stands, in the body you chose, beside the words it said), and sends it with the share as a JPEG. The server keeps it only if it really is a JPEG under 500 KB, serves it at `GET /api/share/<id>/image`, and names it in the page's Open Graph tags. Previews only work once the site is public, since preview crawlers can't sign in.

### Your robot

Each account gets its own 3D robot (`wwwroot/robot.js`, three.js), generated from a seed, in **two bodies** you switch between on the stage (the choice is kept in the browser, and the radio hosts and shared replies use it too):

- **Radio:** built from 1930s audio gear. A walnut cathedral-radio cabinet for a chest with a cloth-and-brass speaker, vacuum tubes on bakelite shoulders, a VU meter, chest knobs, a tuning dial for a visor with slit eyes on it, a carrying handle, and tape reels fanned behind the head on a brass rail.
- **Scrap:** battle-worn. Mismatched salvaged plates that no longer sit straight, welded and bolted patches, exposed cables, hazard stripes, one arm stripped to its frame with a claw and a wire that sparks, a snapped ear fin, a bent antenna, and one salvaged lens eye, cracked, that flickers.

Wood grain, speaker cloth, dial scales, wear and hazard stripes are painted on canvases at load; there are no image files. Both bodies share one animation core, and every part maps to something real (`GET /api/robot`, `src/Remy/Robot.fs`):

- **Tape reels (Radio) or gears behind the chest window (Scrap):** one per recording your replies have drawn on, sized by how much speech came from it, each with a stable colour. While Remy speaks, the one whose recording is speaking spins and glows.
- **Tubes, VU needle and speaker light (Radio) or chest vents (Scrap):** follow the live loudness of the audio (or of your voice, while it listens).
- **Shoulder plates, forearms, pistons, antenna, eyes:** follow the gestures between phrases (transform lifts the shoulders and turns the forearms; warble wobbles the antenna; glitch flickers the eyes; scan sweeps the eyes or the dial needle; power-down dims them). The same plate-shift plays when the page loads and when Remy starts listening.
- **Bolts:** words you wished for that Remy has since learned.
- **Ears and dial needle:** turn with the radio dial.

**Ray-traced idle portrait:** on desktop, after about 3 seconds with no audio, listening or dragging, the robot holds still and a GPU path tracer (three-gpu-pathtracer 0.0.23, loaded only then) renders the scene properly: glass refracts, the glowing eyes light the visor, and shadows soften, refining for up to 400 samples. Any click, drag or audio returns to real time.

The splicer returns a timeline with every reply (what plays when, to within ~0.06 s), which is what the robot syncs to. Materials are physically based, lit by a studio environment with a cool rim light, a pool of light on the wall behind, and bloom on the eyes and glowing parts. Shared replies show the sharer's robot (`GET /api/robot/share/<id>`). Without WebGL, the page falls back to a simple face.

### Remy's moods (TypeSafe AI)

After Claude picks the clips, Remy asks TypeSafe AI's System One model, Jev, through the Sprites TypeSafe connector, ten yes/no questions about the exchange: does the answer sound curious, happy, shy, proud, confused, sleepy or excited; is it energetic; is it a warm, human moment; is it technical. Jev answers each with a confidence from 0 to 1 (`src/Remy/Mood.fs`). The strongest mood sets the robot's eyes and pose, energy sets how fast its gears spin, and warm or technical leans the gestures between phrases towards organic warbles or digital glitches. The mood is saved with the reply, so replays and shared replies look and sound the same. If Jev can't be reached within 8 seconds, Remy carries on with a neutral mood.

### Meaning search

Besides exact words, Claude can search recorded phrases by meaning with `find_meaning`: "I am scared" finds "I am afraid", "thank you so much" finds "Thank you very much!". `corpus/embed.py` cuts every recording into natural phrases (2-8 words, at punctuation and pauses, plus halves of longer ones) and embeds them with a small sentence model (`all-MiniLM-L6-v2`, 384 numbers each) into the `phrases` table. Remy loads the vectors with the library and compares a query against every phrase in memory (about 15 ms for 5,000 phrases). The speech service embeds Claude's queries (`POST /embed`, same model, kept loaded). Learned chapters are embedded as they're added. No external vector database: at this size, brute force is exact and fast.

### Remy learns new words

When Claude wants a word the library doesn't have, `cover_text` reports it missing, and Remy adds it to a wishlist (the `wishes` table). As soon as that happens, while the visitor's request is keeping the Sprite awake, a background learner agent (`src/Remy/Learner.fs`) takes the most-wanted words and asks Claude which public-domain books and chapters are likely to contain them. For example, "turkey" is in *A Christmas Carol*, Stave 5. It then uses three tools, all backed by `corpus/ingest.py`:

- `search_librivox` searches LibriVox audiobooks on the Internet Archive.
- `list_sections` lists a book's chapters and their lengths.
- `add_section` downloads one chapter, transcribes and aligns it, and reports which wanted words it contained.

Only items in the Internet Archive's `librivoxaudio` collection are accepted, because LibriVox releases all its recordings into the public domain. New chapters go live without a restart. Words not found after 3 attempts are given up on. A Sprite pauses when nobody is connected, which would freeze transcription mid-chapter, so each job holds a Sprite task (the Sprite's local API, `/v1/tasks`) that keeps it awake until the job ends (`src/Remy/Sprite.fs`). The page shows what Remy is learning and has learned (`GET /api/learning`).

| Variable | Default | What it limits |
|---|---|---|
| `REMY_LEARN_INTERVAL_MINUTES` | 2 | Minimum time between learning jobs |
| `REMY_LEARN_SECTIONS_PER_JOB` | 2 | Chapters added per job |
| `REMY_LEARN_SECTIONS_PER_DAY` | 12 | Chapters added per day |
| `REMY_LEARN_MAX_SECTION_MINUTES` | 35 | Length of one chapter |
| `REMY_LIBRARY_MAX_HOURS` | 40 | Total library size; learning stops at this size |
| `REMY_LEARN` | `on` | Set to `off` to disable learning |

**Proactive learning.** When no visitor's wishes are waiting, the learner also teaches Remy the most common English words it can't say yet, one chapter at a time, asking Claude for dialogue-heavy chapters rich in everyday words. It pauses when either:

- Remy can say the target share of the 1,000 most common English words, or
- the last 3 proactive chapters each added fewer than 25 new words. Old recordings may never contain some modern words, so this stops it from grinding on.

Proactive chapters use at most half the daily chapter budget, so words people actually ask for always come first. The stats page shows whether proactive learning is on or paused and why, with the target marked on the top-1,000 bar.

| Variable | Default | What it controls |
|---|---|---|
| `REMY_TARGET_TOP1000` | 0.85 | Coverage of the top 1,000 words at which proactive learning stops |
| `REMY_MIN_NEW_WORDS` | 25 | Pause when the last 3 proactive chapters each added fewer new words than this |
| `REMY_PROACTIVE_PER_DAY` | 6 | Proactive chapters per day (out of `REMY_LEARN_SECTIONS_PER_DAY`) |
| `REMY_PROACTIVE` | `on` | Set to `off` to learn only words people ask for |

### API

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

### Is there enough audio?

The stats page (`/stats.html`) answers this in three ways:

1. **Coverage of everyday English:** the share of the 100, 500, 1,000 and 3,000 most common English words that Remy can say. The word list comes from the `wordfreq` package and is loaded into `remy.db` on the Sprite (`corpus/common_words.py`); it isn't committed, because its data is CC BY-SA. Modern words like "video" will never be in pre-1930 recordings, so 100% isn't the goal.
2. **How hard Claude works per reply,** over the last 100 replies: how often the first draft had every word, rewording attempts, missing words, the share of single-word clips, and reply time. Only counts are stored (the `replies` table), never questions.
3. **New words per learned chapter:** each chapter adds fewer new words than the last, so a chapter that adds only a handful means more audio helps little.

## Remy FM

Remy FM's own programmes are made on the Sprite (`Radio.fs`) and played to every listener, joined mid-way as if live:

- **News, 107.9.** Today's headlines come from public RSS feeds (`News.fs`; NPR and BBC News by default, or `REMY_NEWS_FEEDS`, comma-separated). Claude picks three stories (hopeful, curious or science ones; never deaths, violence, disasters, crime or illness, and nothing partisan) and writes a short bulletin in plain, old-fashioned words. Remy then says each line with the usual tools, so a modern story comes out in 1930s radio, Apollo 11 and audiobook voices. The caption shows what was said and the real headline behind it. News words don't go on the learner's wishlist.
- **The Volta & Moth Hour, 106.3.** Two house robots argue a light topic in six lines. **Captain Volta** speaks only with the speeches, mission audio and science writing (`Library.Only`); **Auntie Moth** only with the storybooks, so each has a real voice of its own. Each voice also gets its own colour (Volta a touch higher and metallic, Moth lower in a bigger room), and each has a 3D robot built from its own recordings, which moves only to its own lines.
- **Call in.** A signed-in listener types or speaks to the hosts (`POST /api/show/call`), and both answer live, in character. **TypeSafe AI screens every call first**, in one Jev request: if it's confident (0.7 or more) the caller is rude, asks for something harmful, tries to give the hosts orders, or shares private details, the hosts change the subject with lines spliced straight from the tapes, and Claude is never called. Otherwise the same request decides who picks up: Captain Volta for calls about the future, science and machines, Auntie Moth for home, food, stories and the past; the lead host answers first and the other reacts.
- **Moods on air.** TypeSafe AI reads every host line as it's made: the mood moves that host's robot while the line plays and leans its robot sounds half way from the host's usual towards the line's. The show ducks while the answer plays. A call takes about 15 seconds, costs about $0.08, and comes out of the caller's budget and question limits.
- **Your last reply, 104.9.**

A broadcast is made when someone tunes in and the last one is stale (news after 6 hours, the show after 8), never more than once per 30 minutes per programme, and only within the radio's own daily budget (below). Each takes a few minutes: the lines are spliced in parallel, rendered, coloured and joined (`Render.join`), and the last ten of each kind are kept in the `broadcasts` table. Meanwhile the station plays Remy's greeting. `GET /api/broadcast/news` and `/show` describe the current one (lines, timeline, audio URL); `GET /api/radio/hosts` describes the hosts. With `REMY_DEV=1`, `GET /api/dev/news` shows the headlines and `GET /api/dev/voices?text=...` says the same words in Remy's, Volta's and Moth's voices.

## Watching Remy work

While a reply or a call-in is being made, the page shows each step as it happens: what Remy wants to say, which words are on tape, what meaning search found and where, TypeSafe AI's mood or screening verdict, and the splicing. The page picks a random id, sends it with the request (`progress_id`), and polls `GET /api/progress/<id>?since=<n>`; only the signed-in account that asked can read it, and steps are kept in memory for 10 minutes, never stored. After the reply, the steps fold into "How Remy made this".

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

## Credits

The recordings are public domain: LibriVox readings of *The Wonderful Wizard of Oz* and *The War of the Worlds*, Franklin D. Roosevelt's fireside chat of 3 September 1939, and NASA's Apollo 11 audio, all from the Internet Archive.
