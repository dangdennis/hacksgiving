# The interface

The voice-first main page, the robots, the radio and the live progress display.

## Talking to Remy

The main page (`wwwroot/index.html`) is voice-first, on one dark stage: Remy, the line it spoke, and one glowing orb.

1. **Tap the orb.** The browser records your voice; Remy leans in, its ears tilt forward, and its eyes and glowing parts follow your loudness. The orb (a canvas of drifting lobes in Remy's own colours) swells with your voice.
2. **Tap it again when you're done** (it stops by itself after 15 seconds). Whisper transcribes the recording on the Sprite.
3. **Remy thinks.** Its eyes or dial needle sweep and every reel or gear turns, and the live steps appear above the line.
4. **Remy speaks.** The reply plays by itself. The words Remy really said are set large in a serif face, and each clip lights up as it's spoken. Tap the orb to stop; "Play again" and "Share" sit below.

Every reply plays through one audio element, which the first tap unlocks with a moment of silence: browsers only start audio from a tap, and the reply arrives many seconds later. The keyboard button opens a text box, and the speech-bubble button opens the conversation so far, with "How Remy made this" for each reply. If the microphone is blocked or missing, the page falls back to typing. While Remy thinks there is no dead air: the page plays soft static sweeping across the band with faint chirps (made in the browser with Web Audio), as if Remy were tuning its dial. The page background matches the 3D scene's, so Remy stands in the page rather than in a panel. The radio, library, FAQ and shared-reply pages share that look (`remy.css`): the same dark stage, serif headings and top bar. A robot fades in once its first frame is drawn, and switching bodies cross-fades. Shared replies (`/r/<id>`) show the sharer's robot on the same stage, with one round play button and the spoken line lighting up phrase by phrase. **Link previews carry a picture:** when you press Share, your browser draws a 1200x630 card (your robot as it stands, in the body you chose, beside the words it said), and sends it with the share as a JPEG. The server keeps it only if it really is a JPEG under 500 KB, serves it at `GET /api/share/<id>/image`, and names it in the page's Open Graph tags. Previews only work once the site is public, since preview crawlers can't sign in.

## Your robot

Each account gets its own 3D robot (`wwwroot/robot.js`, three.js), generated from a seed, in one of **four bodies**. The seed picks the body and the account keeps it; there is no switch. The gallery page (`wwwroot/gallery.html`, `GET /api/robots`) shows every account's robot in its world, known only by its number. Each links to a visit page (`visit.html`, `GET /api/robot/seed/<seed>`) where anyone can look at that robot on a full stage; only its owner can talk to it:

- **Radio:** built from 1930s audio gear. A walnut cathedral-radio cabinet for a chest with a cloth-and-brass speaker, vacuum tubes on bakelite shoulders, a VU meter, chest knobs, a tuning dial for a visor with slit eyes on it, a carrying handle, and tape reels fanned behind the head on a brass rail.
- **Scrap:** battle-worn. Mismatched salvaged plates that no longer sit straight, welded and bolted patches, exposed cables, hazard stripes, one arm stripped to its frame with a claw and a wire that sparks, a snapped ear fin, a bent antenna, and one salvaged lens eye, cracked, that flickers.
- **Armour:** the factory-fresh machine. Clean angular plates, a hexagonal chest window over the gears, a crest and a visor.
- **Dome:** rounded and glossy, with pill eyes on a dark face, a round speaker in its chest and its gears under a glass dome on its head.

**The world behind.** Every robot stands in a painted world (`wwwroot/worlds.js`) that fills the whole stage, picked by the seed from twelve: deep space, lunar, alpine, red rock, open ocean, neon city, holographic, underwater, volcano, storm, desert night and a workshop. Each is painted on canvases in layers, sized to the stage's shape, which `robot.js` fixes to the camera and slides by different amounts as you drag the robot round.

- **It lights the robot.** Each world sets the colours of the main light and the two edge lights (`LIGHTS`): magenta and cyan in the neon city, orange in red rock, a cycling rainbow in the holographic one.
- **It moves.** A layer can carry motion (`canvas.fx`): clouds and traffic scroll, waves roll, fish swim, stars twinkle, lava and lamps pulse, nebula gas swells.
- **It reacts.** City windows, auroras, lava and lamps brighten with Remy's voice; the sky dims while it thinks and stars streak past; lightning strikes in the storm on its own, and on a loud word elsewhere.
- **Mirror ground.** In worlds with wet or polished ground (neon city, holographic, ocean, storm, workshop) the floor reflects the robot, on desktop only.

**What a seed rolls** (`worlds.js`: `identity`, `rarity`, `rank`; `Robot.fs`: `temper`):

- **A number** ("Remy No. 0412"), shown on a nameplate on the stage and in the gallery.
- **Rarity**, kept gentle: about two robots in three roll something. Uncommon (1 in 3) get a rare sky: an aurora, a comet, twin moons, or lanterns where there is no sky. Rare (1 in 6) also get a chrome body, Legendary (1 in 10) a gold one, and Mythic (1 in 16) a black body with glowing molten seams that flow and pulse with its voice.
- **Something carried** that changes its outline, for about three in four: a companion drone that orbits it, a jetpack whose flames follow its voice, a halo, a cape of cables or a pennant.
- **Temperament:** grumpy, theatrical, shy, cheerful, deadpan or wistful. It is added to Claude's instructions for that account's replies, so robots differ in how they talk, not only in how they look.
- **Idle life.** It looks about, follows your pointer (the shy one looks away), waves when you arrive, and now and then does something in character: the theatrical one bows, the grumpy one shakes its head, the wistful one looks up and sighs.
- **Standing**, from the number of replies given (5, 20 and 50): each step adds a ring of light round the robot's feet.

**The build reveal.** The first time a browser sees a signed-in account's robot, `robot.reveal()` fades the world up layer by layer and drops the parts into place, lowest first, while the page announces its number, rarity and temperament.

**A living world.** The weather layer drifts (rain falls, snow and dust float), a shooting star crosses when Remy starts to speak and now and then on its own, and worlds with a sun follow the visitor's clock: warm at dawn and dusk, blue at night.

**Rendering speed.** Phones get a lower pixel ratio, a smaller shadow map and lighter edge smoothing; an idle robot is drawn every other frame and not at all when scrolled off screen; a device that still draws slowly drops to one pixel per CSS pixel after the first second and a half. The gallery keeps each robot's picture in the browser, so only new or changed robots are built on a visit.

**Every robot is its own.** The account's seed picks far more than a colour. Radio: the wood (six kinds), the bakelite and metal, the cabinet's width, height and arch, the speaker's style (bars, slats, rings or a sunburst), one to three tubes a shoulder, the meter's side and the number of knobs, the head's size and shape, round, bar or slit eyes, a handle, gramophone horn or pilot lamp on top, and a whip, rabbit-ears or loop aerial. Scrap: the paint and the plates from another machine, the build of the chest, a hex, diamond, octagon or round window, which arm is stripped bare, where the hazard stripes are, which eye is the salvaged lens (or two slits, or a visor), the crest, which ear fin is snapped, exhaust stacks, and where the patches are welded. The traits come from their own random stream, so a robot looks the same on every visit.

**Kept steady.** The glow pass renders into a multisampled buffer so edges stay smooth, shadows are biased against speckle, and textures avoid fine detail that shimmers as the robot moves.

Wood grain, speaker cloth, dial scales, wear and hazard stripes are painted on canvases at load; there are no image files. Both bodies share one animation core, and every part maps to something real (`GET /api/robot`, `src/Remy/Robot.fs`):

- **Tape reels (Radio) or gears behind the chest window (Scrap):** one per recording your replies have drawn on, sized by how much speech came from it, each with a stable colour. While Remy speaks, the one whose recording is speaking spins and glows.
- **Tubes, VU needle and speaker light (Radio) or chest vents (Scrap):** follow the live loudness of the audio (or of your voice, while it listens).
- **Shoulder plates, forearms, pistons, antenna, eyes:** follow the gestures between phrases (transform lifts the shoulders and turns the forearms; warble wobbles the antenna; glitch flickers the eyes; scan sweeps the eyes or the dial needle; power-down dims them). The same plate-shift plays when the page loads and when Remy starts listening.
- **Bolts:** words you wished for that Remy has since learned.
- **Ears and dial needle:** turn with the radio dial.


The splicer returns a timeline with every reply (what plays when, to within ~0.06 s), which is what the robot syncs to. Materials are physically based, lit by a studio environment with a cool rim light, a pool of light on the wall behind, and bloom on the eyes and glowing parts. Shared replies show the sharer's robot (`GET /api/robot/share/<id>`). Without WebGL, the page falls back to a simple face.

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
