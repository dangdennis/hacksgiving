/// Splices clips into one MP3 with ffmpeg: each clip is cut from its source
/// recording, levelled, and joined by a short burst of radio static.
module Remy.Render

open System
open System.Diagnostics
open System.IO
open System.Threading.Tasks
open Remy.Corpus

/// Word times come from forced alignment (corpus/align.py), so the aligned span
/// already contains every letter of the clip. Never cut inside it:
///  - start: a little before the aligned start (soft sounds like "s" barely
///    register as loudness, so searching for silence there would eat them),
///    but never before the previous word ends;
///  - end: walk forward from the aligned end until the sound has died away
///    (30 ms below 12% of the clip's peak), but never into the next word.
let private cutWindow (c: Clip) =
    let ws, e = c.Source.Words, c.Source.Energy
    let prevEnd = if c.First > 0 then ws[c.First - 1].End else 0.0
    let nextStart = if c.Last < ws.Length - 1 then ws[c.Last + 1].Start else c.End + 0.3
    let frame (t: float) = min (e.Length - 1) (max 0 (int (t / frameSeconds)))
    let start = max 0.0 (max prevEnd (c.Start - 0.06))
    let peak = e[frame c.Start .. frame c.End] |> Array.max
    let quiet = peak * 0.12f
    let limit = max c.End (min nextStart (c.End + 0.25))
    let stop =
        seq { frame c.End .. frame limit - 2 }
        |> Seq.tryFind (fun f -> e[f] < quiet && e[f + 1] < quiet && e[f + 2] < quiet)
        |> Option.map (fun f -> min limit (float f * frameSeconds + 0.03))
        |> Option.defaultValue limit
    start, max 0.05 (stop - start)

/// Single words are slowed (pitch preserved) and given a little breathing room.
let singleWordTempo = 0.8

// ---------- Remy's sounds ----------
// Original robot noises, synthesised by ffmpeg (no sound files). Each gap between
// phrases is a small *gesture*: 2-4 layers (FM "voices", servo glides, clicks,
// data chatter, hiss, static), offset in time, mixed, then shaped: metallic
// resonance, formant filtering and vibrato for organic sounds; bit-crushing,
// stutter and stepped pitch for digital ones. Every parameter is drawn from a
// seed taken from the reply's clips, so a replayed or shared reply sounds the
// same while different replies differ. Gestures sit well below the speech.

type private Gesture =
    | Static | Pause | Transform | Warble | Glitch | Hydraulic | Scan   // between phrases
    | BootUp | Tune | PowerDown | WindDown                      // openings / closings

type private Segment =
    | Speech of Clip
    | Fx of Gesture * seed: int

/// One synthesised layer: an ffmpeg input, its own filter, and when it starts (s).
type private Layer = { Input: string list; Filter: string; At: float }

/// Stable string hash (FNV-1a); String.GetHashCode differs between runs in .NET.
let private fnv (s: string) =
    let mutable h = 2166136261u
    for ch in s do h <- (h ^^^ uint32 ch) * 16777619u
    int (h &&& 0x7fffffffu)

/// About 60% of gaps get a robot gesture; the rest are static or a short pause.
let private gapWeights = [ Static, 4; Pause, 1; Transform, 2; Warble, 2; Glitch, 2; Hydraulic, 1; Scan, 1 ]

/// Lean the gestures towards the reply's mood (from Mood.fs): warm moments
/// warble more, technical ones glitch and scan more, the rest are mechanical.
/// `bias` is (warm, digital), each 0-1; None leaves the weights as they are.
let private pickGap (rng: Random) (bias: (float * float) option) (previous: Gesture option) =
    let lean (g: Gesture) =
        match bias with
        | None -> 1.0
        | Some (warm, digital) ->
            match g with
            | Warble -> 0.6 + 1.4 * warm
            | Glitch | Scan -> 0.6 + 1.4 * digital
            | Transform | Hydraulic -> 0.6 + 1.4 * (1.0 - max warm digital)
            | _ -> 1.0
    let options = gapWeights |> List.filter (fun (g, _) -> Some g <> previous) |> List.map (fun (g, w) -> g, float w * lean g)
    let mutable roll = rng.NextDouble() * (options |> List.sumBy snd)
    options |> List.tryFind (fun (_, w) -> roll <- roll - w; roll < 0.0) |> Option.defaultValue (List.last options) |> fst

let private f (x: float) = x.ToString("0.####", Globalization.CultureInfo.InvariantCulture)

/// Deterministic white noise inside an aevalsrc expression (random() can't be seeded).
let private noise (seed: int) =
    let x = $"sin(floor(t*24000)*12.9898+{seed % 1000})*43758.5453"
    $"(2*({x}-floor({x}))-1)"

let private synth (expr: string) (dur: float) = [ "-f"; "lavfi"; "-i"; $"aevalsrc=exprs='{expr}':s=24000:d={f dur}" ]

// --- building blocks; parameters drawn from r ---

let private between (r: Random) lo hi = lo + r.NextDouble() * (hi - lo)

/// Smooth swell over d seconds (0 at both ends).
let private swell (d: float) (shape: float) = $"pow(abs(sin(PI*t/{f d})),{f shape})"

/// Servo motor: an FM-buzzy tone gliding up (dir 1), down (-1) or up-and-back (0).
let private servo (r: Random) (dir: int) (amp: float) =
    let d, b0, span, idx = between r 0.2 0.32, between r 150.0 240.0, between r 200.0 450.0, between r 0.8 2.0
    let ph =
        match dir with
        | 1 -> $"({f b0}*t+{f (span / (2.0 * d))}*t*t)"
        | -1 -> $"({f (b0 + span)}*t-{f (span / (2.0 * d))}*t*t)"
        | _ -> $"({f b0}*t+{f (span * d / Math.PI)}*(1-cos(PI*t/{f d})))"
    synth $"{f amp}*{swell d 0.5}*sin(2*PI*{ph}+{f idx}*sin(2*PI*2.01*{ph}))" d, d

/// Organic FM "voice": wandering pitch, vibrato, a growl that swells and fades.
let private voice (r: Random) (f0: float) (amp: float) =
    let d = between r 0.18 0.34
    let ratio, idx = between r 1.4 2.6, between r 1.5 4.0
    let fv, dv = between r 5.0 9.0, f0 * between r 0.02 0.045          // vibrato
    let fg, dg, pg = between r 1.5 3.5, f0 * between r 0.05 0.12, between r 0.0 6.28  // drift
    let ph = $"({f f0}*t+{f (dv / (2.0 * Math.PI * fv))}*sin(2*PI*{f fv}*t)+{f (dg / (2.0 * Math.PI * fg))}*sin(2*PI*{f fg}*t+{f pg}))"
    synth $"{f amp}*{swell d 0.7}*sin(2*PI*{ph}+{f idx}*sin(PI*t/{f d})*sin(2*PI*{f ratio}*{ph}))" d, d

let private clicks (r: Random) (amp: float) =
    let d, period, seed = between r 0.14 0.24, between r 0.018 0.034, r.Next(1, 100000)
    synth $"{f amp}*{noise seed}*exp(-mod(t,{f period})*420)*(1-0.5*t/{f d})" d, d

let private chatter (r: Random) (amp: float) =
    let d, step, seed = between r 0.16 0.26, between r 0.024 0.036, r.Next(1, 100000)
    let h = $"sin(floor(t/{f step})*78.233+{seed % 1000})*43758.5453"
    synth $"{f amp}*sin(2*PI*(650+1200*({h}-floor({h})))*t)*lt(mod(t,{f step}),{f (step * 0.8)})" d, d

let private clunk (r: Random) (amp: float) =
    let fr, seed = between r 170.0 230.0, r.Next(1, 100000)
    synth $"{f amp}*(sin(2*PI*{f fr}*t)*exp(-t*28)+0.5*sin(2*PI*{f (fr * 2.7)}*t)*exp(-t*40)+0.4*{noise seed}*exp(-t*90))" 0.2, 0.2

let private hiss (r: Random) (amp: float) =
    let d, seed = between r 0.16 0.26, r.Next(1, 100000)
    synth $"{f amp}*{noise seed}*(1-exp(-t*120))*exp(-t*11)" d, d

/// Ring-modulated tone with a stuttering gate: decidedly digital.
let private stutter (r: Random) (amp: float) =
    let d, fr, rm, gate = between r 0.12 0.22, between r 850.0 1500.0, between r 40.0 95.0, between r 0.016 0.03
    synth $"{f amp}*sin(2*PI*{f fr}*t)*sin(2*PI*{f rm}*t)*lt(mod(t,{f gate}),{f (gate * 0.55)})" d, d

/// Stepped pitch sweep (sample-and-hold): a scanner locking on.
let private scan (r: Random) (amp: float) =
    let d, f0, span, step = between r 0.22 0.34, between r 500.0 800.0, between r 500.0 1000.0, between r 0.022 0.035
    synth $"{f amp}*{swell d 0.3}*sin(2*PI*({f f0}+{f span}*floor(t/{f step})*{f (step / d)})*t)" d, d

let private staticBed (r: Random) (d: float) (amp: float) =
    [ "-f"; "lavfi"; "-t"; f d; "-i"; $"anoisesrc=color=pink:amplitude={f amp}:sample_rate=24000:seed={r.Next(1, 100000)}" ]

let private L input filter at = { Input = input; Filter = filter; At = at }

/// The layers of a gesture, and the filter applied after mixing them.
let private gesture (g: Gesture) (seed: int) : Layer list * string =
    let r = Random seed
    let crush bits = $"acrusher=bits={bits}:samples={r.Next(3, 9)}:mix=0.9:aa=1"
    let metal () = $"aecho=0.8:0.55:{r.Next(4, 8)}|{r.Next(9, 15)}:0.32|0.22"
    let sometimes p (filter: string) = if r.NextDouble() < p then "," + filter else ""
    match g with
    | Static ->
        let d = between r 0.1 0.2
        [ yield L (staticBed r d 0.25) "highpass=f=900,lowpass=f=5000,volume=0.6" 0.0
          if r.NextDouble() < 0.35 then  // a faint organic tail now and then
              let v, _ = voice r (between r 300.0 480.0) 0.07
              yield L v "bandpass=f=1100:t=h:w=900" (d * 0.6) ], ""
    | Pause ->
        // just a breath of silence between phrases
        [ L (synth "0" (between r 0.09 0.15)) "" 0.0 ], ""
    | Transform ->
        let s, d = servo r 0 0.12
        let c, _ = clicks r 0.2
        let k, _ = clunk r 0.24
        [ L s "" 0.0; L c "highpass=f=700" (between r 0.03 0.07); L k "" (max 0.05 (d - 0.06)) ], metal () + sometimes 0.25 (crush 8)
    | Warble ->
        let f0 = between r 260.0 520.0
        let a, _ = voice r f0 0.12
        let b, _ = voice r (f0 * between r 1.2 1.6) 0.08
        [ L a "" 0.0; L b "" (between r 0.03 0.08) ],
        $"bandpass=f={f (between r 800.0 1500.0)}:t=h:w={f (between r 700.0 1200.0)},volume=1.6,vibrato=f={f (between r 4.0 7.0)}:d=0.2" + sometimes 0.2 (crush 8)
    | Glitch ->
        let c, _ = chatter r 0.09
        let st, _ = stutter r 0.11
        [ L c "" 0.0; L st "" (between r 0.02 0.08) ], crush (r.Next(5, 8)) + $",tremolo=f={f (between r 16.0 30.0)}:d=0.5"
    | Hydraulic ->
        let k, _ = clunk r 0.22
        let h, _ = hiss r 0.2
        let s, _ = servo r -1 0.07
        [ L k "" 0.0; L h "highpass=f=2200" (between r 0.03 0.06); L s "" 0.02 ], sometimes 0.3 (metal ())
    | Scan ->
        let sc, d = scan r 0.09
        [ L sc "" 0.0; L (staticBed r d 0.12) "highpass=f=900,lowpass=f=5000,volume=0.5" 0.0 ], crush 8
    | BootUp ->
        let k, _ = clunk r 0.24
        let c, _ = chatter r 0.08
        let s, _ = servo r 1 0.1
        [ L k "" 0.0; L c "" 0.09; L s "" 0.16 ], metal () + ",apad=pad_dur=0.08"
    | Tune ->
        let sc, _ = scan r 0.07
        [ L (synth "0.2*sin(2*PI*(350*t+1400*t*t))*(1-t/0.32)" 0.32) "" 0.0
          L (staticBed r 0.3 0.18) "highpass=f=900,lowpass=f=5000,afade=t=out:st=0.1:d=0.2" 0.0
          L sc "" 0.12 ], "apad=pad_dur=0.08"
    | PowerDown ->
        let s, d = servo r -1 0.14
        let k, _ = clunk r 0.2
        [ L s "" 0.0; L k "" (d - 0.04) ], "adelay=110:all=1" + sometimes 0.4 (crush 8)
    | WindDown ->
        let v, d = voice r (between r 380.0 520.0) 0.1
        [ L (synth "0.18*sin(2*PI*(650*t-700*t*t))*(1-t/0.4)" 0.4) "" 0.0; L v "bandpass=f=1000:t=h:w=900" 0.05
          L (fst (clicks r 0.12)) "highpass=f=700" (0.05 + d) ], "adelay=110:all=1"

// ---------- timeline: what plays when, for visuals synced to the audio ----------

/// One stretch of the rendered audio: speech from a recording, or a gesture.
type Segment' = { Start: float; End: float; Kind: string; Source: string; Text: string; Gesture: string }

let private inv = Globalization.CultureInfo.InvariantCulture
let private num (s: string) = Double.Parse(s, inv)

/// Length of one synthesised input, read off its ffmpeg arguments (-t for noise, d= for aevalsrc).
let private inputSeconds (input: string list) =
    match input |> List.tryFindIndex ((=) "-t") with
    | Some i -> num input[i + 1]
    | None ->
        let m = Text.RegularExpressions.Regex.Match(List.last input, @":d=([0-9.]+)$")
        if m.Success then num m.Groups[1].Value else 0.0

/// Extra length a post-filter chain adds (apad pads the end, adelay shifts the start).
let private postSeconds (post: string) =
    let pads = Text.RegularExpressions.Regex.Matches(post, @"apad=pad_dur=([0-9.]+)") |> Seq.sumBy (fun m -> num m.Groups[1].Value)
    let delays = Text.RegularExpressions.Regex.Matches(post, @"adelay=([0-9]+)") |> Seq.sumBy (fun m -> num m.Groups[1].Value / 1000.0)
    pads + delays

let private gestureSeconds (g: Gesture) (seed: int) (extra: string) =
    let layers, post = gesture g seed
    let body = layers |> List.map (fun l -> l.At + inputSeconds l.Input) |> List.max
    body + postSeconds post + postSeconds extra

let private speechSeconds (c: Clip) =
    let _, dur = cutWindow c
    if c.IsSingleWord then dur / singleWordTempo + 0.2 else dur

/// Add one gesture's inputs to `args` and its sub-graph (ending in [label]) to `chains`.
let private addGesture (args: ResizeArray<string>) (chains: ResizeArray<string>) (inputIndex: int ref) (g: Gesture) (seed: int) (label: string) (extra: string) =
    let layers, post = gesture g seed
    let names =
        [ for j, l in List.indexed layers do
            args.AddRange l.Input
            let k = inputIndex.Value
            inputIndex.Value <- k + 1
            let filt = if l.Filter = "" then "" else "," + l.Filter
            let delay = if l.At > 0.001 then $",adelay={int (l.At * 1000.0)}:all=1" else ""
            let name = $"{label}_{j}"
            chains.Add $"[{k}:a]aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono{filt}{delay}[{name}]"
            yield $"[{name}]" ]
    let mix = if names.Length = 1 then $"{names.Head}anull" else $"""{String.concat "" names}amix=inputs={names.Length}:normalize=0:duration=longest"""
    // post filters are comma-joined pieces, some optional: drop empty pieces
    let tail = [ post; extra ] |> List.collect (fun x -> x.Split(',') |> List.ofArray) |> List.filter (fun x -> x.Trim() <> "") |> String.concat ","
    chains.Add $"""{mix},aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono{(if tail = "" then "" else "," + tail)},aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono[{label}]"""

let private runFfmpeg (args: ResizeArray<string>) : Task<byte[]> =
    task {
        let psi = ProcessStartInfo("ffmpeg", RedirectStandardOutput = true, RedirectStandardError = true)
        for a in args do psi.ArgumentList.Add a
        match Environment.GetEnvironmentVariable "REMY_DUMP_FFMPEG" with
        | null | "" -> ()
        | path -> File.WriteAllLines(path, args)
        use p = Process.Start psi
        use ms = new MemoryStream()
        let errTask = p.StandardError.ReadToEndAsync()
        do! p.StandardOutput.BaseStream.CopyToAsync ms
        do! p.WaitForExitAsync()
        let! err = errTask
        if p.ExitCode <> 0 then failwith $"ffmpeg failed: {err}"
        return ms.ToArray()
    }

/// Join the segments, apply the radio EQ and encode. asetpts renumbers timestamps:
/// mixed, delayed layers leave gaps that made the MP3 encoder emit loud garbage.
let private finish (args: ResizeArray<string>) (chains: ResizeArray<string>) (labels: string list) =
    let order = labels |> List.map (fun l -> $"[{l}]") |> String.concat ""
    let graph = String.concat ";" chains + $";{order}concat=n={labels.Length}:v=0:a=1[cat];anoisesrc=color=pink:amplitude=0.02:sample_rate=24000:seed=7[bed];[cat][bed]amix=inputs=2:duration=first:normalize=0,highpass=f=250,lowpass=f=3800,alimiter=limit=0.9,aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono,asetpts=N/SR/TB[out]"
    args.AddRange [ "-filter_complex"; graph; "-map"; "[out]"; "-c:a"; "libmp3lame"; "-q:a"; "4"; "-f"; "mp3"; "pipe:1" ]
    runFfmpeg args

/// Splice the clips with Remy's sounds into an MP3, and say what plays when.
let private gapSounds = Environment.GetEnvironmentVariable "REMY_GAP_SOUNDS" = "1"

let render (rawDir: string) (clips: Clip list) (bias: (float * float) option) : Task<byte[] * Segment' list> =
    if List.isEmpty clips then invalidArg "clips" "no clips"
    let seed = fnv (clips |> List.map _.Id |> String.concat "|")
    let rng = Random seed
    let segments =
        // Sounds are reactions, not separators: one before the reply and one after, fitted to the mood
        // (warm moments warble, technical ones scan and glitch, otherwise the dial tunes in and winds down).
        let warm, digital = defaultArg bias (0.3, 0.3)
        let opening = if warm >= 0.6 then Warble elif digital >= 0.6 then Scan elif rng.Next 2 = 0 then Tune else BootUp
        let closing = if warm >= 0.6 then Warble elif digital >= 0.6 then Glitch elif rng.Next 2 = 0 then PowerDown else WindDown
        [ yield Fx(opening, rng.Next())
          let mutable previous = None
          for i, c in List.indexed clips do
              if i > 0 then
                  // Smooth by default: a breath between phrases. The robot's sounds open and close the reply;
                  // REMY_GAP_SOUNDS=1 puts them back between phrases too.
                  // between phrases: a breath, or a blip of static when the dial moves to another recording
                  let g = if gapSounds then pickGap rng bias previous elif clips[i - 1].Source.Id <> c.Source.Id then Static else Pause
                  previous <- Some g
                  yield Fx(g, rng.Next())
              yield Speech c
          yield Fx(closing, rng.Next()) ]
    let timeline =
        let mutable t = 0.0
        [ for seg in segments do
            let start = t
            match seg with
            | Speech c ->
                t <- t + speechSeconds c
                yield { Start = start; End = t; Kind = "speech"; Source = c.Source.Id; Text = c.Text; Gesture = "" }
            | Fx (g, sd) ->
                t <- t + gestureSeconds g sd ""
                yield { Start = start; End = t; Kind = "gesture"; Source = ""; Text = ""; Gesture = (sprintf "%A" g).ToLowerInvariant() } ]
        |> List.map (fun x -> { x with Start = Math.Round(x.Start, 3); End = Math.Round(x.End, 3) })
    let args = ResizeArray<string>([ "-nostdin"; "-v"; "error" ])
    let chains = ResizeArray<string>()
    let next = ref 0
    let labels =
        [ for i, seg in List.indexed segments do
            let label = $"s{i}"
            match seg with
            | Speech c ->
                let start, dur = cutWindow c
                args.AddRange [ "-ss"; $"%.3f{start}"; "-t"; $"%.3f{dur}"; "-i"; Path.Combine(rawDir, c.Source.Id + ".mp3") ]
                let k = next.Value
                next.Value <- k + 1
                let slow = if c.IsSingleWord then $",atempo={singleWordTempo},adelay=100:all=1,apad=pad_dur=0.1" else ""
                chains.Add $"[{k}:a]aresample=24000,aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono,speechnorm=e=8:r=0.0001:l=1,afade=t=in:d=0.035,areverse,afade=t=in:d=0.06,areverse{slow},aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono[{label}]"
            | Fx (g, sd) -> addGesture args chains next g sd label ""
            yield label ]
    task {
        let! mp3 = finish args chains labels
        return mp3, timeline
    }

/// A reply made of sound alone ("yes", "no", "happy", "sad", "thanks", "laugh", "puzzled"): two or three gestures.
let sound (name: string) (seed: int) : Task<byte[] * Segment' list> =
    let gestures =
        match name with
        | "yes" -> [ Tune; Warble ]
        | "no" -> [ Glitch; WindDown ]
        | "happy" -> [ Warble; Transform; Warble ]
        | "sad" -> [ Hydraulic; WindDown ]
        | "thanks" -> [ Warble; Tune ]
        | "laugh" -> [ Warble; Glitch; Warble ]
        | _ -> [ Scan; Static; Scan ]
    let args = ResizeArray<string>([ "-nostdin"; "-v"; "error" ])
    let chains = ResizeArray<string>()
    let next = ref 0
    let mutable t = 0.0
    let timeline = ResizeArray<Segment'>()
    let labels =
        [ for i, g in List.indexed gestures do
            let label = $"r{i}"
            let sd = seed + i * 7919
            addGesture args chains next g sd label ""
            let d = gestureSeconds g sd ""
            timeline.Add { Start = Math.Round(t, 3); End = Math.Round(t + d, 3); Kind = "gesture"; Source = ""; Text = ""; Gesture = (sprintf "%A" g).ToLowerInvariant() }
            t <- t + d
            yield label ]
    task {
        let! mp3 = finish args chains labels
        return mp3, List.ofSeq timeline
    }

/// Every gesture once, with pauses between: for auditioning the palette
/// (served at /api/dev/sounds with REMY_DEV=1). `variant` picks different seeds.
let palette (variant: int) : Task<byte[]> =
    let gestures = [ Static; Pause; Transform; Warble; Glitch; Hydraulic; Scan; BootUp; Tune; PowerDown; WindDown ]
    let args = ResizeArray<string>([ "-nostdin"; "-v"; "error" ])
    let chains = ResizeArray<string>()
    let next = ref 0
    let labels =
        [ for i, g in List.indexed gestures do
            let label = $"p{i}"
            addGesture args chains next g (1000 + i * 7919 + variant * 104729) label "apad=pad_dur=0.7"
            yield label ]
    finish args chains labels

/// Exact length of an MP3 in seconds, by decoding it: piped MP3s have no length
/// header, so ffprobe could only estimate from the bitrate (off by seconds for VBR).
let private mp3Seconds (path: string) : Task<float> =
    task {
        let psi = ProcessStartInfo("ffmpeg", RedirectStandardOutput = true, RedirectStandardError = true)
        for a in [ "-nostdin"; "-v"; "error"; "-i"; path; "-f"; "s16le"; "-ac"; "1"; "-ar"; "8000"; "pipe:1" ] do psi.ArgumentList.Add a
        use p = Process.Start psi
        let errTask = p.StandardError.ReadToEndAsync()
        let buf = Array.zeroCreate<byte> 65536
        let mutable total = 0L
        let mutable n = 1
        while n > 0 do
            let! k = p.StandardOutput.BaseStream.ReadAsync(buf, 0, buf.Length)
            n <- k
            total <- total + int64 k
        do! p.WaitForExitAsync()
        let! _ = errTask
        return float total / 16000.0
    }

/// One rendered line of a radio broadcast, with the filter that gives its speaker
/// their own colour ("" for none; it must keep the duration, e.g. asetrate+atempo).
type Part = { Mp3: byte[]; Timeline: Segment' list; Colour: string }

/// Join rendered lines into one broadcast with a short pause between them.
/// Returns the MP3, the joined timeline, and where each part starts and ends (s).
let join (parts: Part list) (pause: float) : Task<byte[] * Segment' list * (float * float) list> =
    task {
        if parts.IsEmpty then invalidArg "parts" "nothing to join"
        let dir = Path.Combine(Path.GetTempPath(), "remy-join-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory dir |> ignore
        try
            let files = parts |> List.mapi (fun i p -> let f = Path.Combine(dir, $"{i}.mp3") in File.WriteAllBytes(f, p.Mp3); f)
            let! lengths = files |> List.map mp3Seconds |> Task.WhenAll
            let args = ResizeArray<string>([ "-nostdin"; "-v"; "error" ])
            for f in files do args.AddRange [ "-i"; f ]
            let n = parts.Length
            let chains =
                [ for i, p in List.indexed parts do
                    let colour = if String.IsNullOrWhiteSpace p.Colour then "" else p.Colour + ","
                    let pad = if i < n - 1 then $",apad=pad_dur={f pause}" else ""
                    yield $"[{i}:a]aresample=24000,aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono,{colour}aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono{pad}[p{i}]" ]
            let order = [ for i in 0 .. n - 1 -> $"[p{i}]" ] |> String.concat ""
            let graph = String.concat ";" chains + $";{order}concat=n={n}:v=0:a=1,alimiter=limit=0.9,asetpts=N/SR/TB[out]"
            args.AddRange [ "-filter_complex"; graph; "-map"; "[out]"; "-c:a"; "libmp3lame"; "-q:a"; "4"; "-f"; "mp3"; "pipe:1" ]
            let! mp3 = runFfmpeg args
            let mutable t = 0.0
            let spans = ResizeArray()
            let timeline = ResizeArray<Segment'>()
            for i, p in List.indexed parts do
                let start = t
                for s in p.Timeline do
                    timeline.Add { s with Start = Math.Round(start + s.Start, 3); End = Math.Round(start + min s.End lengths[i], 3) }
                t <- t + lengths[i]
                spans.Add(Math.Round(start, 3), Math.Round(t, 3))
                if i < n - 1 then t <- t + pause
            return mp3, List.ofSeq timeline, List.ofSeq spans
        finally
            try Directory.Delete(dir, true) with _ -> ()
    }
