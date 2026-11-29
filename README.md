# Remy

Remy is a robot whose voice box is broken. You talk to it, and it answers only by splicing together clips of old public-domain recordings: fireside chats, Apollo 11 mission audio and audiobooks.

Built for [Fly.io Hacksgiving](https://fly.io/hacksgiving/). Written in F#, running on a [Sprite](https://sprites.dev), with the Anthropic and TypeSafe AI connectors.

## What it does

- **Talks in borrowed voices.** Claude decides what to say, then searches the clip library by exact words and by meaning until every word is one somebody really recorded. ffmpeg splices the clips with synthesised robot sounds.
- **Listens.** Tap the orb and speak; Whisper transcribes you on the Sprite.
- **Finds things out.** Web search, weather, time, Wikipedia, headlines, arithmetic, and notes it keeps about you.
- **Learns.** Missing words go on a wishlist; Remy finds a LibriVox chapter that has them and transcribes it. Words no recording has are built from pieces of other words and kept only if speech models agree on what they say.
- **Has a body.** Each invite code gets its own 3D robot, in one of four bodies (Radio, Scrap, Armour, Dome), each standing in its own painted world, with a gallery of everyone's robots. TypeSafe AI sets its mood.
- **Broadcasts.** Remy FM reads the news in old voices and hosts a call-in show between two arguing robots.

## Run it

```sh
deploy/sprite.sh remy        # build and serve on a Sprite named remy
```

The deploy script copies the source to the Sprite, builds the clip library and the app there, and starts the services. Details, invite codes and budgets: [docs/operations.md](docs/operations.md).

## Layout

| Path | What |
|---|---|
| `src/Remy/` | The F# app: agent, splicer, radio, sign-in, budgets, web pages |
| `corpus/` | Python tools: fetch, transcribe, align, embed, learn, forge |
| `deploy/` | Sprite deploy scripts and invite-code tool |
| `docs/` | The details |

## Docs

- [How Remy works](docs/how-it-works.md): the reply pipeline, world tools, meaning search, learning, the word forge, moods.
- [The interface](docs/interface.md): talking to Remy, the robots, Remy FM, live progress.
- [Running Remy](docs/operations.md): deploying, invite codes, spending caps, limits, the API.

## Credits

The recordings are public domain: LibriVox readings of *The Wonderful Wizard of Oz* and *The War of the Worlds*, Franklin D. Roosevelt's fireside chat of 3 September 1939, and NASA's Apollo 11 audio, all from the Internet Archive.
