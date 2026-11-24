# Remy 📻🤖

Remy is a small robot whose voice box is broken. It can't speak on its own, so it answers you by splicing together snippets of old public-domain recordings (audiobooks, fireside chats and NASA mission audio), with bursts of radio static in between.

Built for [Fly.io Hacksgiving](https://fly.io/hacksgiving/). It's written in F# and runs on a Sprite.

## How it works

1. **The clip library.** `corpus/fetch.py` downloads the recordings listed in `corpus/sources.json` from the Internet Archive. `corpus/transcribe.py` transcribes them with Whisper (faster-whisper), keeping a timestamp for every word. Any run of consecutive words in one recording is a usable clip.
2. **Claude writes the reply.** Claude decides what Remy wants to say, but it can only say it with words that were really recorded. It searches the library with two tools until the reply works with what exists:
   - `cover_text` splits a sentence into the longest phrases the library has, and lists the words it doesn't have.
   - `find_phrase` lists every recording of an exact phrase, so Claude can choose between voices.

   The final answer is structured output: what Remy meant, plus the clip ids in playback order.
3. **Splicing.** `Render.fs` uses ffmpeg to cut each clip, level it, add static between clips, give the whole thing a radio-like EQ, and encode it as MP3.

| File | What it does |
|---|---|
| `src/Remy/Corpus.fs` | Word index, phrase search, greedy longest-phrase cover |
| `src/Remy/Agent.fs` | Claude tool-use loop (official Anthropic .NET SDK, called from F#) |
| `src/Remy/Render.fs` | ffmpeg splicing |
| `src/Remy/Program.fs` | ASP.NET Core endpoints |
| `src/Remy/wwwroot/index.html` | Web UI |

### API

- `POST /api/ask {"message", "session_id"?}`: Remy answers the question in spliced audio.
- `POST /api/say {"message"}`: "repeat after me". Splices the text directly, without Claude.
- `GET /api/sources`: the recordings in the library and their licenses.

## Build the clip library

```sh
pip install faster-whisper
python3 corpus/fetch.py        # data/raw/*.mp3
python3 corpus/transcribe.py   # data/words/*.json (set WHISPER_MODEL to change the model; default small.en)
```

To add voices, add entries to `corpus/sources.json` (public-domain recordings only) and rerun both scripts.

## Run locally

Needs the .NET 10 SDK and ffmpeg.

```sh
export ANTHROPIC_API_KEY=...
REMY_DATA=$PWD/data dotnet run --project src/Remy --no-launch-profile
```

## Deploy to a Sprite

```sh
sprite login
deploy/sprite.sh remy
```

The script publishes a self-contained Linux binary, pushes it and the clip library to the Sprite, installs ffmpeg, and runs Remy as a Sprite service on port 8080.

The Claude API key goes through a Sprites connector, so it never sits on the Sprite. Create an Anthropic connector in the Fly dashboard, then deploy with its gateway URL:

```sh
REMY_ANTHROPIC_BASE_URL=https://api.sprites.dev/v1/gateway/<provider>/<connection_id> deploy/sprite.sh remy
```

## Credits

The recordings are public domain: LibriVox readings of *The Wonderful Wizard of Oz* and *The War of the Worlds*, Franklin D. Roosevelt's fireside chat of 3 September 1939, and NASA's Apollo 11 audio, all from the Internet Archive.
