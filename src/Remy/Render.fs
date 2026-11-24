/// Splices clips into one MP3 with ffmpeg: each clip is cut from its source
/// recording, levelled, and joined by a short burst of radio static.
module Remy.Render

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

let render (rawDir: string) (clips: Clip list) : Task<byte[]> =
    task {
        let n = List.length clips
        if n = 0 then invalidArg "clips" "no clips"
        let args = ResizeArray<string>([ "-nostdin"; "-v"; "error" ])
        for c in clips do
            let start, dur = cutWindow c
            args.AddRange [ "-ss"; $"%.3f{start}"; "-t"; $"%.3f{dur}"
                            "-i"; Path.Combine(rawDir, c.Source.Id + ".mp3") ]
        // static bursts between clips
        for i in 1 .. n - 1 do
            let len = 0.08 + 0.05 * float (i % 3)
            args.AddRange [ "-f"; "lavfi"; "-t"; $"%.2f{len}"
                            "-i"; $"anoisesrc=color=pink:amplitude=0.25:sample_rate=24000:seed={i}" ]
        let clipChains =
            clips |> List.mapi (fun i c ->
                let slow = if c.IsSingleWord then $",atempo={singleWordTempo},adelay=100:all=1,apad=pad_dur=0.1" else ""
                $"[{i}:a]aresample=24000,aformat=channel_layouts=mono,speechnorm=e=8:r=0.0001:l=1,afade=t=in:d=0.015,areverse,afade=t=in:d=0.02,areverse{slow}[c{i}]")
        let staticChains =
            [ for i in 1 .. n - 1 ->
                $"[{n + i - 1}:a]aformat=channel_layouts=mono,highpass=f=900,lowpass=f=5000,volume=0.6[s{i}]" ]
        let order =
            [ for i in 0 .. n - 1 do
                yield $"[c{i}]"
                if i < n - 1 then yield $"[s{i + 1}]" ]
            |> String.concat ""
        let graph =
            String.concat ";" (clipChains @ staticChains)
            + $";{order}concat=n={2 * n - 1}:v=0:a=1,highpass=f=250,lowpass=f=3800,alimiter=limit=0.9[out]"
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
