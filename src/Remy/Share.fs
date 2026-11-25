/// Shareable replies: a visitor can save one of Remy's replies (audio, caption,
/// clips and, if they choose, their question) and get a link, /r/<id>.
module Remy.Share

open System
open System.Net
open System.Security.Cryptography
open System.Text.Json

type ClipInfo = { text: string; source: string }

type Shared = { Id: string; Question: string option; Caption: string; Clips: ClipInfo list; Audio: byte[]; Timeline: string; Mood: string }

let private alphabet = "abcdefghijkmnpqrstuvwxyz23456789" // no look-alikes (l/1, o/0)

let private newId () =
    RandomNumberGenerator.GetBytes 8 |> Array.map (fun b -> alphabet[int b % alphabet.Length]) |> String

let create (question: string option) (caption: string) (clips: ClipInfo list) (audio: byte[]) (timeline: obj) (mood: string) =
    let id = newId ()
    use con = Db.openConn ()
    Db.exec con "INSERT INTO shares(id, question, caption, clips, audio, timeline, mood) VALUES ($id, $q, $c, $cl, $a, $t, $m)"
        [ "$id", box id; "$q", box (Option.toObj question); "$c", box caption
          "$cl", box (JsonSerializer.Serialize clips); "$a", box audio
          "$t", box (JsonSerializer.Serialize(timeline, JsonSerializerOptions(PropertyNamingPolicy = JsonNamingPolicy.CamelCase)))
          "$m", box mood ]
    id

let get (id: string) : Shared option =
    if String.IsNullOrEmpty id || id.Length > 16 || id |> Seq.exists (fun ch -> not (alphabet.Contains ch)) then None else
    use con = Db.openConn ()
    Db.query con "SELECT question, caption, clips, audio, coalesce(timeline, '[]'), coalesce(mood, '') FROM shares WHERE id = $id" [ "$id", box id ] (fun r ->
        { Id = id
          Question = (if r.IsDBNull 0 then None else Some(r.GetString 0))
          Caption = r.GetString 1
          Clips = JsonSerializer.Deserialize<ClipInfo list>(r.GetString 2)
          Audio = r.GetFieldValue<byte[]> 3
          Timeline = r.GetString 4
          Mood = r.GetString 5 })
    |> List.tryHead

let private h (s: string) = WebUtility.HtmlEncode s

/// The share page, rendered on the server so link previews (Open Graph) show Remy's caption.
let page (s: Shared) =
    let title = match s.Question with Some q -> $"Remy answers: {q}" | None -> "Remy says something"
    let chips = s.Clips |> List.map (fun c -> $"""<span class="clip" title="{h c.source}">{h c.text}</span>""") |> String.concat ""
    let sources = s.Clips |> List.map _.source |> List.distinct |> List.map h |> String.concat " · "
    let question = match s.Question with Some q -> $"""<div class="q">{h q}</div>""" | None -> ""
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
<style>
  :root { --bg:#f4efe6; --fg:#24211d; --muted:#6f675c; --card:#fffdf8; --accent:#d9480f; --accent2:#1c7c7d; --line:#ddd3c2; --chip:#efe6d6; --on-accent2:#fff; --stage:#e7dfd1; }
  @media (prefers-color-scheme: dark) { :root { --bg:#161513; --fg:#efe9de; --muted:#a39a8b; --card:#211f1b; --accent:#ff7a3d; --accent2:#4fc3c4; --line:#38342d; --chip:#2b2823; --on-accent2:#0f2a2a; --stage:#1d1a17; } }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.5 ui-sans-serif, system-ui, sans-serif; }
  main { max-width:640px; margin:0 auto; padding:32px 16px 48px; display:flex; flex-direction:column; gap:14px; }
  h1 { margin:0; font-size:1.4rem; } .sub { margin:0; color:var(--muted); }
  .q { align-self:flex-end; background:var(--accent); color:#fff; padding:10px 14px; border-radius:14px 14px 4px 14px; max-width:85%; overflow-wrap:anywhere; }
  .a { background:var(--card); border:1px solid var(--line); border-radius:14px 14px 14px 4px; padding:14px; }
  .clips { display:flex; flex-wrap:wrap; gap:6px; } .clip { background:var(--chip); border-radius:8px; padding:3px 8px; cursor:help; }
  .meant { color:var(--muted); font-size:.92rem; margin-top:10px; } .meant b { color:var(--fg); font-weight:600; }
  audio { width:100%; margin-top:10px; }
  .src { color:var(--muted); font-size:.85rem; }
  a.cta { align-self:flex-start; background:var(--accent2); color:var(--on-accent2); text-decoration:none; padding:10px 16px; border-radius:10px; }
  .stage { height:300px; border-radius:18px; overflow:hidden; background:var(--stage); }
  .stage:empty { display:none; }
  @media (max-width:520px) { .stage { height:240px; } }
</style>
<script type="importmap">
{ "imports": {
    "three": "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js",
    "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/",
    "three/examples/jsm/": "https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/",
    "three-mesh-bvh": "https://cdn.jsdelivr.net/npm/three-mesh-bvh@0.8.3/src/index.js",
    "three-gpu-pathtracer": "https://cdn.jsdelivr.net/npm/three-gpu-pathtracer@0.0.23/build/index.module.js" } }
</script>
</head>
<body>
<main>
  <div class="stage" id="stage"></div>
  <div><h1>📻 Remy</h1><p class="sub">A little robot with a broken voice box. It talks in snippets of old public-domain recordings.</p></div>
  {{question}}
  <div class="a">
    <div class="clips">{{chips}}</div>
    <div class="meant">In plain English: <b>{{h s.Caption}}</b></div>
    <audio id="player" controls src="/api/share/{{s.Id}}/audio"></audio>
  </div>
  <p class="src">Voices from: {{sources}}</p>
  <a class="cta" href="/">Ask Remy yourself →</a>
</main>
<script type="module">
  // The sharer's robot, playing along with the shared reply (see /robot.js).
  import { createRobot, webglAvailable } from '/robot.js';
  if (webglAvailable()) {
    const d = await (await fetch('/api/robot/share/{{s.Id}}')).json();
    const robot = await createRobot(document.getElementById('stage'), d.robot);
    const a = document.getElementById('player');
    a.addEventListener('play', () => robot.play(a, d.timeline, d.mood));
  }
</script>
</body>
</html>"""
