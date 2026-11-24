/// Splices clips into one MP3 with ffmpeg: each clip is cut from its source
/// recording, levelled, and joined by a short burst of radio static.
module Remy.Render

open System.Diagnostics
open System.IO
open System.Threading.Tasks
open Remy.Corpus

let private clamp lo hi (x: float) = max lo (min hi x)

/// Whisper's word boundaries are tight and short words lose their edges, so
/// widen each cut into the silence around it (up to 80% of the gap to the
/// neighbouring word), with a floor that always rescues clipped consonants.
let private cutWindow (c: Clip) =
    let ws = c.Source.Words
    let single = c.IsSingleWord
    let prevEnd = if c.First > 0 then ws[c.First - 1].End else 0.0
    let nextStart = if c.Last < ws.Length - 1 then ws[c.Last + 1].Start else c.End + 1.0
    let before = clamp (if single then 0.06 else 0.03) (if single then 0.20 else 0.12) ((c.Start - prevEnd) * 0.8)
    let after = clamp (if single then 0.08 else 0.05) (if single then 0.25 else 0.15) ((nextStart - c.End) * 0.8)
    let start = max 0.0 (c.Start - before)
    start, c.End + after - start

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
