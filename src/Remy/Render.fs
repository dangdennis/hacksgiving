/// Splices clips into one MP3 with ffmpeg: each clip is cut from its source
/// recording, levelled, and joined by a short burst of radio static.
module Remy.Render

open System.Diagnostics
open System.IO
open System.Threading.Tasks
open Remy.Corpus

let private clamp lo hi (x: float) = max lo (min hi x)

/// Whisper's word boundaries are only approximate, and in connected speech it
/// often makes neighbouring words touch. So cut at the quietest 10 ms frame
/// near each boundary: inside a real pause when there is one (leaving a little
/// silence), otherwise at the dip between the words. Never past the neighbour.
let private quietestNear (energy: float32[]) (lo: float) (hi: float) (target: float) =
    let f0, f1 = max 0 (int (lo / frameSeconds)), min (energy.Length - 1) (int (hi / frameSeconds))
    if f1 <= f0 then target else
    let window = energy[f0..f1]
    let mn, mx = Array.min window, Array.max window
    let quiet = mn + 0.15f * (mx - mn)
    // among quiet frames, the one closest to Whisper's boundary
    [ f0..f1 ]
    |> List.filter (fun f -> energy[f] <= quiet)
    |> List.minBy (fun f -> abs (float f * frameSeconds - target))
    |> fun f -> float f * frameSeconds

let private cutWindow (c: Clip) =
    let ws, e = c.Source.Words, c.Source.Energy
    let prevEnd = if c.First > 0 then ws[c.First - 1].End else 0.0
    let nextStart = if c.Last < ws.Length - 1 then ws[c.Last + 1].Start else c.End + 0.3
    let start =
        let cut = quietestNear e (max (prevEnd - 0.04) (c.Start - 0.12)) (c.Start + 0.04) c.Start
        // in a real pause, back off 20 ms of silence, but stay out of the previous word
        if cut < c.Start then max prevEnd (cut - 0.02) else cut
    let stop =
        let cut = quietestNear e (c.End - 0.04) (min (nextStart + 0.04) (c.End + 0.15)) c.End
        if cut > c.End then min nextStart (cut + 0.03) else cut
    let start = max 0.0 start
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
