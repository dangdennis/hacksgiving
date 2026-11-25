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
// Original robot noises, synthesised by ffmpeg (no sound files). Each is short
// and quieter than the speech. A reply's choices are seeded from its clips, so
// a replayed or shared reply sounds the same, but different replies differ.

type private Sound =
    | Static | Beep | Servo | Ratchet | Chatter | Clunk | Hiss   // between phrases
    | Chirp | Whir                                               // openings / closings

type private Segment =
    | Speech of Clip
    | Fx of Sound * seed: int

/// Stable string hash (FNV-1a); String.GetHashCode differs between runs in .NET.
let private fnv (s: string) =
    let mutable h = 2166136261u
    for ch in s do h <- (h ^^^ uint32 ch) * 16777619u
    int (h &&& 0x7fffffffu)

let private gapWeights = [ Static, 4; Servo, 2; Beep, 1; Ratchet, 1; Chatter, 1; Clunk, 1; Hiss, 1 ]

let private pickGap (rng: Random) (previous: Sound option) =
    let options = gapWeights |> List.filter (fun (s, _) -> Some s <> previous)
    let mutable roll = rng.Next(options |> List.sumBy snd)
    options |> List.find (fun (_, w) -> roll <- roll - w; roll < 0) |> fst

/// Deterministic white noise in an aevalsrc expression (random() can't be seeded).
let private noise (seed: int) =
    let x = $"sin(floor(t*24000)*12.9898+{seed % 1000})*43758.5453"
    $"(2*({x}-floor({x}))-1)"

/// ffmpeg input arguments and filter chain for one sound.
let private fx (sound: Sound) (seed: int) : string list * string =
    let r = Random seed
    let between lo hi = lo + r.NextDouble() * (hi - lo)
    let f (x: float) = x.ToString("0.###", Globalization.CultureInfo.InvariantCulture)
    let synth (expr: string) (dur: float) = [ "-f"; "lavfi"; "-i"; $"aevalsrc=exprs='{expr}':s=24000:d={f dur}" ]
    match sound with
    | Static ->
        [ "-f"; "lavfi"; "-t"; f (between 0.08 0.18); "-i"; $"anoisesrc=color=pink:amplitude=0.25:sample_rate=24000:seed={seed % 100000}" ],
        "highpass=f=900,lowpass=f=5000,volume=0.6"
    | Beep ->
        // two quick tones, "bee-boop"
        let hi, lo = between 1050.0 1300.0, between 720.0 900.0
        synth $"0.17*sin(2*PI*if(lt(t,0.075),{f hi},{f lo})*t)*lt(mod(t,0.075),0.06)" 0.15, ""
    | Servo ->
        // a motor whir gliding up and back down, with a little buzz
        let d, b0, span = between 0.18 0.28, between 170.0 260.0, between 220.0 420.0
        let ph = $"({f b0}*t+{f (span * d / Math.PI)}*(1-cos(PI*t/{f d})))"
        synth $"0.15*pow(abs(sin(PI*t/{f d})),0.6)*(sin(2*PI*{ph})+0.35*sin(4*PI*{ph})+0.15*sin(6*PI*{ph}))" d, ""
    | Ratchet ->
        // a quick train of mechanical clicks
        let d, period = between 0.16 0.26, between 0.022 0.034
        synth $"0.3*{noise seed}*exp(-mod(t,{f period})*420)*(1-0.5*t/{f d})" d, "highpass=f=700"
    | Chatter ->
        // rapid random-pitched blips, like a processor thinking
        let d, step = between 0.16 0.24, between 0.028 0.036
        let h = $"sin(floor(t/{f step})*78.233+{seed % 1000})*43758.5453"
        synth $"0.1*sin(2*PI*(650+1100*({h}-floor({h})))*t)*lt(mod(t,{f step}),{f (step * 0.8)})" d, ""
    | Clunk ->
        // a part locking into place (pitched up: the radio filter drops real bass)
        let fr = between 170.0 230.0
        synth $"0.36*sin(2*PI*{f fr}*t)*exp(-t*28)+0.18*sin(2*PI*{f (fr * 2.7)}*t)*exp(-t*40)+0.14*{noise seed}*exp(-t*90)" 0.2, ""
    | Hiss ->
        // a short hydraulic release
        synth $"0.22*{noise seed}*(1-exp(-t*120))*exp(-t*12)" (between 0.16 0.24), "highpass=f=2200"
    | Chirp ->
        // rising sweep, like a dial being tuned in
        synth "0.2*sin(2*PI*(350*t+1400*t*t))*(1-t/0.32)" 0.32, "apad=pad_dur=0.08"
    | Whir ->
        // falling tone, powering down
        synth "0.2*sin(2*PI*(650*t-700*t*t))*(1-t/0.4)" 0.4, "adelay=120:all=1"

let render (rawDir: string) (clips: Clip list) : Task<byte[]> =
    task {
        if List.isEmpty clips then invalidArg "clips" "no clips"
        let seed = fnv (clips |> List.map _.Id |> String.concat "|")
        let rng = Random seed
        let segments =
            [ // opening: tuning chirp, or a boot-up (clunk + chatter)
              if rng.Next 2 = 0 then yield Fx(Chirp, rng.Next())
              else
                  yield Fx(Clunk, rng.Next())
                  yield Fx(Chatter, rng.Next())
              let mutable previous = None
              for i, c in List.indexed clips do
                  if i > 0 then
                      let g = pickGap rng previous
                      previous <- Some g
                      yield Fx(g, rng.Next())
                  yield Speech c
              // closing: power-down whir, or a servo winding down + clunk
              if rng.Next 2 = 0 then yield Fx(Whir, rng.Next())
              else
                  yield Fx(Servo, rng.Next())
                  yield Fx(Clunk, rng.Next()) ]
        let args = ResizeArray<string>([ "-nostdin"; "-v"; "error" ])
        let chains = ResizeArray<string>()
        for i, seg in List.indexed segments do
            match seg with
            | Speech c ->
                let start, dur = cutWindow c
                args.AddRange [ "-ss"; $"%.3f{start}"; "-t"; $"%.3f{dur}"; "-i"; Path.Combine(rawDir, c.Source.Id + ".mp3") ]
                let slow = if c.IsSingleWord then $",atempo={singleWordTempo},adelay=100:all=1,apad=pad_dur=0.1" else ""
                chains.Add $"[{i}:a]aresample=24000,aformat=channel_layouts=mono,speechnorm=e=8:r=0.0001:l=1,afade=t=in:d=0.015,areverse,afade=t=in:d=0.02,areverse{slow}[s{i}]"
            | Fx (sound, sd) ->
                let input, filter = fx sound sd
                args.AddRange input
                let extra = if filter = "" then "" else "," + filter
                chains.Add $"[{i}:a]aformat=channel_layouts=mono{extra}[s{i}]"
        let order = segments |> List.mapi (fun i _ -> $"[s{i}]") |> String.concat ""
        let graph =
            String.concat ";" chains
            + $";{order}concat=n={segments.Length}:v=0:a=1,highpass=f=250,lowpass=f=3800,alimiter=limit=0.9[out]"
        args.AddRange [ "-filter_complex"; graph; "-map"; "[out]"; "-c:a"; "libmp3lame"; "-q:a"; "4"; "-f"; "mp3"; "pipe:1" ]

        let psi = ProcessStartInfo("ffmpeg", RedirectStandardOutput = true, RedirectStandardError = true)
        for a in args do psi.ArgumentList.Add a
        use p = Process.Start psi
        use ms = new MemoryStream()
        let errTask = p.StandardError.ReadToEndAsync()
        do! p.StandardOutput.BaseStream.CopyToAsync ms
        do! p.WaitForExitAsync()
        let! err = errTask
        if p.ExitCode <> 0 then failwith $"ffmpeg failed: {err}"
        return ms.ToArray()
    }

/// Every sound once, with pauses between, in the order of the README's palette
/// table: for auditioning the palette (served at /api/dev/sounds with REMY_DEV=1).
let palette () : Task<byte[]> =
    task {
        let sounds = [ Static; Beep; Servo; Ratchet; Chatter; Clunk; Hiss; Chirp; Whir ]
        let args = ResizeArray<string>([ "-nostdin"; "-v"; "error" ])
        let chains = ResizeArray<string>()
        for i, snd in List.indexed sounds do
            let input, filter = fx snd (1000 + i * 7919)
            args.AddRange input
            let extra = if filter = "" then "" else "," + filter
            chains.Add $"[{i}:a]aformat=channel_layouts=mono{extra},apad=pad_dur=0.7[s{i}]"
        let order = sounds |> List.mapi (fun i _ -> $"[s{i}]") |> String.concat ""
        let graph = String.concat ";" chains + $";{order}concat=n={sounds.Length}:v=0:a=1,highpass=f=250,lowpass=f=3800,alimiter=limit=0.9[out]"
        args.AddRange [ "-filter_complex"; graph; "-map"; "[out]"; "-c:a"; "libmp3lame"; "-q:a"; "4"; "-f"; "mp3"; "pipe:1" ]
        let psi = ProcessStartInfo("ffmpeg", RedirectStandardOutput = true, RedirectStandardError = true)
        for a in args do psi.ArgumentList.Add a
        use p = Process.Start psi
        use ms = new MemoryStream()
        let err = p.StandardError.ReadToEndAsync()
        do! p.StandardOutput.BaseStream.CopyToAsync ms
        do! p.WaitForExitAsync()
        let! e = err
        if p.ExitCode <> 0 then failwith $"ffmpeg failed: {e}"
        return ms.ToArray()
    }
