/// Shareable replies: a visitor can save one of Remy's replies (audio, caption,
/// clips and, if they choose, their question) and get a link, /r/<id>.
module Remy.Share

open System
open System.Net
open System.Security.Cryptography
open System.Text.Json

type ClipInfo = { text: string; source: string }

type Shared = { Id: string; Question: string option; Caption: string; Clips: ClipInfo list; Audio: byte[]; Timeline: string; Mood: string; HasImage: bool }

let private alphabet = "abcdefghijkmnpqrstuvwxyz23456789" // no look-alikes (l/1, o/0)

let private newId () =
    RandomNumberGenerator.GetBytes 8 |> Array.map (fun b -> alphabet[int b % alphabet.Length]) |> String

/// The picture for link previews: a JPEG card drawn in the sharer's browser (their robot and the
/// words it said), sent as a data URL. Kept only if it really is a JPEG of a sensible size.
let cardOf (dataUrl: string) : byte[] option =
    let prefix = "data:image/jpeg;base64,"
    if isNull dataUrl || not (dataUrl.StartsWith prefix) || dataUrl.Length > 800_000 then None else
    try
        let bytes = Convert.FromBase64String(dataUrl.Substring prefix.Length)
        if bytes.Length > 1000 && bytes.Length <= 500_000 && bytes[0] = 0xFFuy && bytes[1] = 0xD8uy && bytes[2] = 0xFFuy then Some bytes else None
    with _ -> None

let private ensureImageColumn =
    lazy (try (use con = Db.openConn () in Db.exec con "ALTER TABLE shares ADD COLUMN image BLOB" []) with _ -> ())   // already there

let create (question: string option) (caption: string) (clips: ClipInfo list) (audio: byte[]) (timeline: obj) (mood: string) (image: byte[] option) =
    ensureImageColumn.Force()
    let id = newId ()
    use con = Db.openConn ()
    Db.exec con "INSERT INTO shares(id, question, caption, clips, audio, timeline, mood, image) VALUES ($id, $q, $c, $cl, $a, $t, $m, $i)"
        [ "$id", box id; "$q", box (Option.toObj question); "$c", box caption
          "$cl", box (JsonSerializer.Serialize clips); "$a", box audio
          "$t", box (JsonSerializer.Serialize(timeline, JsonSerializerOptions(PropertyNamingPolicy = JsonNamingPolicy.CamelCase)))
          "$m", box mood; "$i", (match image with Some b -> box b | None -> box DBNull.Value) ]
    id

let private validId (id: string) = not (String.IsNullOrEmpty id) && id.Length <= 16 && id |> Seq.forall alphabet.Contains

let image (id: string) : byte[] option =
    if not (validId id) then None else
    ensureImageColumn.Force()
    use con = Db.openConn ()
    Db.query con "SELECT image FROM shares WHERE id = $id AND image IS NOT NULL" [ "$id", box id ] (fun r -> r.GetFieldValue<byte[]> 0) |> List.tryHead

let get (id: string) : Shared option =
    if not (validId id) then None else
    ensureImageColumn.Force()
    use con = Db.openConn ()
    Db.query con "SELECT question, caption, clips, audio, coalesce(timeline, '[]'), coalesce(mood, ''), image IS NOT NULL FROM shares WHERE id = $id" [ "$id", box id ] (fun r ->
        { Id = id
          Question = (if r.IsDBNull 0 then None else Some(r.GetString 0))
          Caption = r.GetString 1
          Clips = JsonSerializer.Deserialize<ClipInfo list>(r.GetString 2)
          Audio = r.GetFieldValue<byte[]> 3
          Timeline = r.GetString 4
          Mood = r.GetString 5
          HasImage = r.GetBoolean 6 })
    |> List.tryHead

let private h (s: string) = WebUtility.HtmlEncode s

/// The share page, rendered on the server so link previews (Open Graph) show Remy's caption and,
/// when the sharer's browser made one, a picture of their robot. `origin` is the site's address.
let page (origin: string) (s: Shared) =
    let title = match s.Question with Some q -> $"Remy answers: {q}" | None -> "Remy says something"
    // the words Remy really said: one span per clip, lit as it plays
    let words =
        s.Clips |> List.map (fun c -> $"""<span title="{h c.source}">{h (c.text.TrimEnd(',', ';', ':'))}</span>""") |> String.concat " "
    let sources = s.Clips |> List.map _.source |> List.distinct |> List.map h |> String.concat " · "
    let question = match s.Question with Some q -> $"""<p class="asked">Someone asked: “{h q}”</p>""" | None -> ""
    let card =
        if not s.HasImage then """<meta name="twitter:card" content="summary">""" else
        $"""<meta property="og:image" content="{h origin}/api/share/{s.Id}/image">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">"""
    $$"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{h title}}</title>
<meta name="description" content="{{h s.Caption}}">
<meta property="og:title" content="{{h title}}">
<meta property="og:description" content="{{h s.Caption}}">
<meta property="og:type" content="website">
{{card}}
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#010203">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/remy.css">
<style>
  .topnav { position:absolute; top:0; left:0; right:0; z-index:3; max-width:none; }
  .stage-box { position:relative; height:clamp(280px, 52dvh, calc(100dvh - 320px)); overflow:hidden; }
  .stage { position:absolute; inset:0; }
  .stage-box::after { content:''; position:absolute; left:0; right:0; bottom:0; height:90px; pointer-events:none; background:linear-gradient(to bottom, transparent, var(--bg)); }
  main { max-width:760px; margin:0 auto; padding:0 18px 48px; text-align:center; }
  .asked { color:var(--muted); font-size:.92rem; margin:0; overflow-wrap:anywhere; }
  .spoken { font:400 clamp(1.45rem, 3.4vw, 2.1rem)/1.28 var(--display); margin:6px auto 0; max-width:26em; overflow-wrap:anywhere; }
  .spoken span { transition:opacity .25s, color .25s, text-shadow .25s; cursor:help; }
  .spoken.playing span { opacity:.3; }
  .spoken.playing span.done { opacity:.9; }
  .spoken.playing span.on { opacity:1; color:var(--accent); text-shadow:0 0 22px color-mix(in srgb, var(--accent) 55%, transparent); }
  .play { margin:18px auto 0; width:76px; height:76px; border-radius:50%; border:0; cursor:pointer; display:grid; place-items:center; color:var(--on-accent);
          background:radial-gradient(circle at 40% 35%, #ffd9a0, var(--accent) 55%, #7a3410); box-shadow:0 0 34px rgba(255,138,61,.4); transition:transform .15s; }
  .play:hover { transform:scale(1.05); } .play svg { width:30px; height:30px; fill:currentColor; }
  .src { color:var(--muted); font-size:.82rem; margin:22px auto 0; max-width:40em; }
  a.cta { display:inline-block; margin-top:18px; color:var(--fg); text-decoration:none; padding:9px 18px; border-radius:999px; border:1px solid var(--line); transition:border-color .2s; }
  a.cta:hover { border-color:var(--muted); }
</style>
<script type="importmap">
{ "imports": {
    "three": "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js",
    "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/",
    "three/examples/jsm/": "https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/",
    "three-mesh-bvh": "https://cdn.jsdelivr.net/npm/three-mesh-bvh@0.8.3/src/index.js",
    "three-gpu-pathtracer": "https://cdn.jsdelivr.net/npm/three-gpu-pathtracer@0.0.23/build/index.module.js" } }
</script>
</head>
<body>
<nav class="topnav" aria-label="Remy"><a class="name" href="/">Remy</a><a href="/radio.html">Radio</a><a href="/gallery.html">Gallery</a><a href="/faq.html">FAQ</a></nav>
<div class="stage-box"><div class="stage" id="stage"></div></div>
<main>
  {{question}}
  <div class="spoken" id="spoken">{{words}}</div>
  <button class="play" id="play" aria-label="Play Remy's reply"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="playIcon" d="M8 5.5v13l11-6.5z"/></svg></button>
  <audio id="player" preload="auto" src="/api/share/{{s.Id}}/audio"></audio>
  <p class="src">A robot with a broken voice box, speaking in public-domain recordings. Voices from: {{sources}}</p>
  <a class="cta" href="/">Talk to Remy yourself →</a>
</main>
<script type="module">
  // The sharer's robot plays along with the shared reply (see /robot.js), and each
  // phrase lights up as it is spoken (the timeline's speech segments are the clips, in order).
  const a = document.getElementById('player'), line = document.getElementById('spoken'), icon = document.getElementById('playIcon');
  let robot = null, timeline = null, mood = null;
  document.getElementById('play').addEventListener('click', () => {
    if (!a.paused) { a.pause(); return; }
    robot?.play(a, timeline, mood);
    a.play().catch(() => {});
  });
  a.addEventListener('play', () => { icon.setAttribute('d', 'M7 5h4v14H7zM13 5h4v14h-4z'); });
  for (const ev of ['pause', 'ended']) a.addEventListener(ev, () => {
    icon.setAttribute('d', 'M8 5.5v13l11-6.5z'); line.classList.remove('playing');
    [...line.children].forEach(c => c.classList.remove('on', 'done'));
  });
  a.addEventListener('timeupdate', () => {
    if (!timeline || a.paused) return;
    const speech = timeline.filter(s => s.kind === 'speech');
    const i = speech.findIndex(s => a.currentTime >= s.start && a.currentTime < s.end);
    line.classList.add('playing');
    [...line.children].forEach((c, k) => { c.classList.toggle('on', k === i); if (i >= 0) c.classList.toggle('done', k < i); });
  });
  try {
    const { createRobot, webglAvailable } = await import('/robot.js?v=8');
    if (webglAvailable()) {
      const d = await (await fetch('/api/robot/share/{{s.Id}}')).json();
      timeline = d.timeline; mood = d.mood;
      robot = await createRobot(document.getElementById('stage'), d.robot);
    }
  } catch (e) { console.error('robot', e); }
</script>
</body>
</html>"""
