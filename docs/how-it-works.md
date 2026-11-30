# How Remy works

How a reply is made, from your voice to spliced audio, and how Remy grows its library.

## The pipeline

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

## What Remy can find out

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

## Meaning search

Besides exact words, Claude can search recorded phrases by meaning with `find_meaning`: "I am scared" finds "I am afraid", "thank you so much" finds "Thank you very much!". `corpus/embed.py` cuts every recording into natural phrases (2-8 words, at punctuation and pauses, plus halves of longer ones) and embeds them with a small sentence model (`all-MiniLM-L6-v2`, 384 numbers each) into the `phrases` table. Remy loads the vectors with the library and compares a query against every phrase in memory (about 15 ms for 5,000 phrases). The speech service embeds Claude's queries (`POST /embed`, same model, kept loaded). Learned chapters are embedded as they're added. No external vector database: at this size, brute force is exact and fast.

## Remy learns new words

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

## The word forge

When Claude wants a word no recording has, Remy builds it from pieces of words it does have (`corpus/forge.py`, run in the background by `Forge.fs`), and uses it only if it passes an examination.

- **Building.** "internet" becomes "inter" (from "internal") + "net" (from "sunbonnet"). The first piece must start a library word and the last must end one. The letters are located in the audio by the forced-alignment model, cut, levelled and cross-faded. Spelling is a poor guide to sound ("ers" in "hers" is not the "ers" in "brewers"), so TypeSafe AI's Jev rates every candidate piece by sound in one call (about 0.3 s), and the best-rated combinations are tried first, up to six.
- **Examining.** Whisper small.en must hear the word on its own and write exactly the target. Then at least one more check must agree: Whisper hears it between two real phrases, or a second listener agrees (Whisper base.en, or the letters a wav2vec2 model hears are 70% the target's). The first candidate to pass becomes a one-word recording (`fw-<word>`); a word that fails stays unsaid and isn't retried for a week.
- **Testing the examiner.** `forge.py eval` checks it against what can be known: real recorded words should pass, and impostors (a real recording of a similar word posing as the target) must fail. Latest run: 72.5% of 40 real words passed, and 2 of 40 impostors got through ("steal" as "steel", which sounds the same, and "presents" as "present"). Requiring all three checks let no impostor through but turned away about half of real words.
- **Your ear.** `/words.html` lists every attempt with a play button, what each listener heard, and thumbs up or down. A thumbs-down removes the word at once, and the page counts how often the examination agreed with you.

In a 38-word experiment, the spelling rule alone was heard correctly for 16 words, Jev-chosen pieces for 19, and trying several candidates and keeping the one Whisper hears best for 28. A forged word takes roughly 6 to 30 seconds, so it is ready for the next reply, not the current one. Claude is told a clip is pieced together, and the library prefers a real recording as soon as Remy learns one.

## Remy's moods (TypeSafe AI)

After Claude picks the clips, Remy asks TypeSafe AI's System One model, Jev, through the Sprites TypeSafe connector, ten yes/no questions about the exchange: does the answer sound curious, happy, shy, proud, confused, sleepy or excited; is it energetic; is it a warm, human moment; is it technical. Jev answers each with a confidence from 0 to 1 (`src/Remy/Mood.fs`). The strongest mood sets the robot's eyes and pose, energy sets how fast its gears spin, and warm or technical leans the gestures between phrases towards organic warbles or digital glitches. The mood is saved with the reply, so replays and shared replies look and sound the same. If Jev can't be reached within 8 seconds, Remy carries on with a neutral mood.

## Is there enough audio?

The stats page (`/stats.html`) answers this in three ways:

1. **Coverage of everyday English:** the share of the 100, 500, 1,000 and 3,000 most common English words that Remy can say. The word list comes from the `wordfreq` package and is loaded into `remy.db` on the Sprite (`corpus/common_words.py`); it isn't committed, because its data is CC BY-SA. Modern words like "video" will never be in pre-1930 recordings, so 100% isn't the goal.
2. **How hard Claude works per reply,** over the last 100 replies: how often the first draft had every word, rewording attempts, missing words, the share of single-word clips, and reply time. Only counts are stored (the `replies` table), never questions.
3. **New words per learned chapter:** each chapter adds fewer new words than the last, so a chapter that adds only a handful means more audio helps little.


## A second source: Voice of America

LibriVox books are old texts, so they lack modern words. `corpus/ingest.py` also takes episodes of Voice of America Learning English (`voa-list`, `voa-add`, `voa-seed <n>`): modern speech, read slowly and clearly. Material VOA produces itself is in the public domain (credit: Voice of America); a story whose page credits the Associated Press, Reuters or AFP is refused. Episodes go through the same pipeline as a LibriVox chapter (download, Whisper, forced alignment, phrase vectors) and are stored as sources `voa-<hash>`.
