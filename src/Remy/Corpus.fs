/// The clip library: every word Whisper heard in the source recordings, with
/// timestamps. Any run of consecutive words in one recording is a usable clip.
module Remy.Corpus

open System
open System.Collections.Generic
open System.IO
open System.Text.RegularExpressions

/// Prob: Whisper's confidence in the word. Align: forced-alignment score (0-1), or -1 if not aligned.
type Word = { Text: string; Norm: string; Start: float; End: float; Prob: float; Align: float }

/// Energy: RMS loudness of the recording in 10 ms frames, used to find clean cut points.
type Source = { Id: string; Title: string; License: string; Words: Word[]; Energy: float32[] }

let frameSeconds = 0.01

/// A clip is words [First..Last] (inclusive) of one source. Id format: "src:first-last".
type Clip =
    { Source: Source; First: int; Last: int }
    member c.Id = $"{c.Source.Id}:{c.First}-{c.Last}"
    member c.Text = c.Source.Words[c.First..c.Last] |> Array.map _.Text |> String.concat " "
    member c.Start = c.Source.Words[c.First].Start
    member c.End = c.Source.Words[c.Last].End
    /// How sure we are the clip says what it claims and is cut in the right place.
    member c.Confidence =
        c.Source.Words[c.First..c.Last] |> Array.averageBy (fun w -> w.Prob * (if w.Align >= 0.0 then w.Align else 0.5))
    member c.IsSingleWord = c.First = c.Last
    /// A word Remy built from pieces of other words (corpus/forge.py), not a recording of the word itself.
    member c.IsPieced = c.Source.Id.StartsWith "fw-"
    /// Silence (by timestamps) before and after the clip, capped at 0.2 s.
    member c.GapBefore = if c.First = 0 then 0.2 else min 0.2 (c.Start - c.Source.Words[c.First - 1].End)
    member c.GapAfter =
        if c.Last = c.Source.Words.Length - 1 then 0.2 else min 0.2 (c.Source.Words[c.Last + 1].Start - c.End)

let private nonWord = Regex(@"[^a-z0-9']+", RegexOptions.Compiled)

/// Short words that are unintelligible on their own when cut out of speech.
let functionWords =
    set [ "a"; "an"; "the"; "my"; "i"; "to"; "of"; "in"; "on"; "at"; "is"; "it"; "and"; "or"; "but"; "for"
          "be"; "am"; "are"; "was"; "as"; "by"; "so"; "we"; "he"; "me"; "us"; "do"; "if"; "up"; "oh"; "with"; "that"; "this" ]

/// Lowercase, keep letters/digits/apostrophes, split into tokens.
let tokenize (s: string) =
    nonWord.Replace(s.ToLowerInvariant().Replace("’", "'"), " ").Split(' ', StringSplitOptions.RemoveEmptyEntries)
    |> Array.map (fun t -> t.Trim '\'')
    |> Array.filter (fun t -> t <> "")

/// Meaning vectors for natural phrases (corpus/embed.py): row i of Vecs (Dim floats,
/// unit length) is the phrase Sources[Src[i]].Words[First[i]..Last[i]].
type Phrases = { Dim: int; Vecs: float32[]; Src: int[]; First: int[]; Last: int[] }

let noPhrases = { Dim = 384; Vecs = [||]; Src = [||]; First = [||]; Last = [||] }

type Library(sources: Source[], phrases: Phrases) =
    // token -> every (source index, word index) where it occurs
    let index = Dictionary<string, ResizeArray<struct (int * int)>>()
    do
        sources |> Array.iteri (fun si src ->
            src.Words |> Array.iteri (fun wi w ->
                if w.Norm <> "" then
                    match index.TryGetValue w.Norm with
                    | true, l -> l.Add(struct (si, wi))
                    | _ -> index[w.Norm] <- ResizeArray [ struct (si, wi) ]))

    let byId = sources |> Array.map (fun s -> s.Id, s) |> dict

    member _.Sources = sources
    /// Real recordings only: not the one-word sources the word forge makes.
    member _.Recordings = sources |> Array.filter (fun s -> not (s.Id.StartsWith "fw-"))
    member _.PhraseCount = phrases.Src.Length

    /// The recorded phrases closest in meaning to a query vector (cosine similarity;
    /// all vectors are unit length, so a dot product). Brute force: a few ms for
    /// tens of thousands of phrases (about 2.4 ms for 20,000).
    member _.Meaning(query: float32[], k: int) : (Clip * float32) list =
        let d, n = phrases.Dim, phrases.Src.Length
        if query.Length <> d || n = 0 then [] else
        let scores = Array.zeroCreate<float32> n
        let q = Numerics.Vector<float32>.Count
        for i in 0 .. n - 1 do
            let off = i * d
            let mutable acc = Numerics.Vector<float32>.Zero
            let mutable j = 0
            while j + q <= d do
                acc <- acc + Numerics.Vector<float32>(phrases.Vecs, off + j) * Numerics.Vector<float32>(query, j)
                j <- j + q
            let mutable sum = Numerics.Vector.Dot(acc, Numerics.Vector<float32>.One)
            while j < d do
                sum <- sum + phrases.Vecs[off + j] * query[j]
                j <- j + 1
            scores[i] <- sum
        // keep only the best k*3 while scanning (a min-heap), instead of sorting every score:
        // measured 3x faster at ~20k phrases, same results
        let keep = k * 3
        let best = PriorityQueue<int, float32>()
        let mutable top = 0
        let mutable lowest = 0.0f
        for i in 0 .. n - 1 do
            if best.Count < keep then best.Enqueue(i, scores[i])
            elif best.TryPeek(&top, &lowest) && scores[i] > lowest then best.DequeueEnqueue(i, scores[i]) |> ignore
        let ranked = [| while best.Count > 0 do yield best.Dequeue() |] |> Array.rev
        [ for i in ranked do
            yield { Source = sources[phrases.Src[i]]; First = phrases.First[i]; Last = phrases.Last[i] }, scores[i] ]
        |> List.distinctBy (fun (c, _) -> c.Text.ToLowerInvariant().Trim('.', ',', '!', '?', ';', ':'))
        |> List.truncate k
    /// The same library limited to some recordings (a radio host's voices),
    /// phrase vectors included.
    member _.Only(keep: Source -> bool) : Library =
        let kept = sources |> Array.indexed |> Array.filter (fun (_, s) -> keep s)
        let remap = kept |> Array.mapi (fun ni (oi, _) -> oi, ni) |> dict
        let rows = [| for i in 0 .. phrases.Src.Length - 1 do if remap.ContainsKey phrases.Src[i] then yield i |]
        let d = phrases.Dim
        let vecs = Array.zeroCreate<float32> (rows.Length * d)
        rows |> Array.iteri (fun ni oi -> Array.blit phrases.Vecs (oi * d) vecs (ni * d) d)
        Library(kept |> Array.map snd,
                { Dim = d; Vecs = vecs
                  Src = rows |> Array.map (fun i -> remap[phrases.Src[i]])
                  First = rows |> Array.map (fun i -> phrases.First[i])
                  Last = rows |> Array.map (fun i -> phrases.Last[i]) })
    /// Whether any recording contains this (normalised) word.
    member _.Knows(token: string) = index.ContainsKey token
    member _.WordCount = sources |> Array.sumBy _.Words.Length
    member _.VocabularySize = index.Count

    /// Every place the exact token sequence occurs, best-sounding first.
    member _.Find(tokens: string[], ?limit: int) : Clip list =
        if tokens.Length = 0 then [] else
        match index.TryGetValue tokens[0] with
        | false, _ -> []
        | true, starts ->
            [ for struct (si, wi) in starts do
                let ws = sources[si].Words
                if wi + tokens.Length <= ws.Length
                   && Seq.forall2 (fun (w: Word) t -> w.Norm = t) ws[wi .. wi + tokens.Length - 1] tokens then
                    { Source = sources[si]; First = wi; Last = wi + tokens.Length - 1 } ]
            // Prefer recordings with a natural pause on both sides (clean cuts, no bleed
            // from neighbouring words) and, for single words, longer, stressed ones.
            |> List.sortByDescending (fun c ->
                let isolation = (max 0.0 c.GapBefore + max 0.0 c.GapAfter) / 0.4
                if c.IsSingleWord then c.Confidence * min 1.0 ((c.End - c.Start) / 0.45) * (0.2 + 0.8 * isolation)
                else c.Confidence * (0.6 + 0.4 * isolation))
            |> List.truncate (defaultArg limit 1000)

    /// Cover the text with clips, choosing the split with the fewest single-word
    /// clips (a lone function word costs most), then the fewest clips overall.
    /// Returns, in order, either a clip or a word that exists nowhere in the library.
    member this.Cover(text: string) : Choice<Clip, string> list =
        let toks = tokenize text
        let n = toks.Length
        let clipCost (len: int) (first: string) =
            if len >= 2 then 1.0 elif functionWords.Contains first then 8.0 else 4.0
        // best.[i] = cheapest cover of toks[i..]
        let best = Array.create (n + 1) (0.0, [])
        for i in n - 1 .. -1 .. 0 do
            let options =
                [ for len in 1 .. min 12 (n - i) do
                    match this.Find(toks[i .. i + len - 1], 1) with
                    | c :: _ ->
                        let rest, parts = best[i + len]
                        // a pieced-together word is rougher than a real one, but far better than nothing
                        yield (if c.IsPieced then 6.0 else clipCost len toks[i]) + rest, Choice1Of2 c :: parts
                    | [] -> ()
                  let rest, parts = best[i + 1]
                  yield 20.0 + rest, Choice2Of2 toks[i] :: parts ]
            best[i] <- List.minBy fst options
        snd best[0]

    /// Parse "src:first-last" and validate it against the library.
    member _.TryClip(id: string) : Clip option =
        let m = Regex.Match(id.Trim(), @"^([\w-]+):(\d+)-(\d+)$")
        if not m.Success then None else
        match byId.TryGetValue m.Groups[1].Value with
        | true, src ->
            let a, b = int m.Groups[2].Value, int m.Groups[3].Value
            if a <= b && b < src.Words.Length && b - a < 40 then Some { Source = src; First = a; Last = b } else None
        | _ -> None

    /// A few words either side of a clip, so Claude can judge how it will sound.
    member _.Context(c: Clip) =
        let ws = c.Source.Words
        let a, b = max 0 (c.First - 4), min (ws.Length - 1) (c.Last + 4)
        [ for i in a..b ->
            (if i = c.First then "[" else "") + ws[i].Text + (if i = c.Last then "]" else "") ]
        |> String.concat " "

/// RMS loudness per 10 ms frame, computed with ffmpeg on first load and cached
/// in the energy table.
let private energy (con: Microsoft.Data.Sqlite.SqliteConnection) (rawDir: string) (id: string) : float32[] =
    let cached = Db.query con "SELECT frames FROM energy WHERE source_id=$id" [ "$id", box id ] (fun r -> r.GetFieldValue<byte[]> 0)
    let bytes =
        match cached with
        | b :: _ -> b
        | [] ->
            let psi = Diagnostics.ProcessStartInfo("ffmpeg", RedirectStandardOutput = true, RedirectStandardError = true)
            for a in [ "-nostdin"; "-v"; "error"; "-i"; Path.Combine(rawDir, id + ".mp3"); "-f"; "s16le"; "-ac"; "1"; "-ar"; "16000"; "-" ] do
                psi.ArgumentList.Add a
            use p = Diagnostics.Process.Start psi
            use ms = new MemoryStream()
            p.StandardOutput.BaseStream.CopyTo ms
            p.WaitForExit()
            let pcm = ms.ToArray()
            let per = 160 // 10 ms at 16 kHz
            let frames =
                Array.init (pcm.Length / 2 / per) (fun f ->
                    let mutable acc = 0.0
                    for k in 0 .. per - 1 do
                        let v = float (BitConverter.ToInt16(pcm, (f * per + k) * 2)) / 32768.0
                        acc <- acc + v * v
                    float32 (sqrt (acc / float per)))
            let b = Array.zeroCreate<byte> (frames.Length * 4)
            frames |> Array.iteri (fun i v -> BitConverter.GetBytes(v).CopyTo(b, i * 4))
            Db.exec con "INSERT OR REPLACE INTO energy(source_id, frames) VALUES ($id, $f)" [ "$id", box id; "$f", box b ]
            b
    Array.init (bytes.Length / 4) (fun i -> BitConverter.ToSingle(bytes, i * 4))

/// Load every recording and its words from data/remy.db.
let load (rawDir: string) =
    use con = Db.openConn ()
    let heads =
        Db.query con "SELECT id, title, license FROM sources ORDER BY id" []
            (fun r -> r.GetString 0, r.GetString 1, r.GetString 2)
    let sources =
        [| for id, title, license in heads do
            let words =
                Db.query con "SELECT w, s, e, p, a FROM words WHERE source_id=$id ORDER BY idx" [ "$id", box id ]
                    (fun r ->
                        let text = r.GetString 0
                        { Text = text
                          Norm = tokenize text |> String.concat ""
                          Start = r.GetDouble 1
                          End = r.GetDouble 2
                          Prob = r.GetDouble 3
                          Align = r.GetDouble 4 })
                |> Array.ofList
            if words.Length > 0 && File.Exists(Path.Combine(rawDir, id + ".mp3")) then
                yield { Id = id; Title = title; License = license; Words = words; Energy = energy con rawDir id } |]
    // a pieced-together word steps aside once Remy has a real recording of it
    let realWords = HashSet<string>(seq { for s in sources do if not (s.Id.StartsWith "fw-") then for w in s.Words -> w.Norm })
    let sources = sources |> Array.filter (fun s -> not (s.Id.StartsWith "fw-") || not (realWords.Contains s.Words[0].Norm))
    // meaning vectors for phrases (missing until corpus/embed.py has run)
    let index = sources |> Array.mapi (fun i s -> s.Id, i) |> dict
    let rows =
        try
            Db.query con "SELECT source_id, first, last, vec FROM phrases ORDER BY id" [] (fun r ->
                r.GetString 0, r.GetInt32 1, r.GetInt32 2, r.GetFieldValue<byte[]> 3)
        with _ -> []
    let rows = rows |> List.filter (fun (s, a, b, v) -> index.ContainsKey s && v.Length = 384 * 4 && b < sources[index[s]].Words.Length && a <= b) |> Array.ofList
    let vecs = Array.zeroCreate<float32> (rows.Length * 384)
    rows |> Array.iteri (fun i (_, _, _, v) -> Buffer.BlockCopy(v, 0, vecs, i * 384 * 4, v.Length))
    let phrases =
        { Dim = 384; Vecs = vecs
          Src = rows |> Array.map (fun (s, _, _, _) -> index[s])
          First = rows |> Array.map (fun (_, a, _, _) -> a)
          Last = rows |> Array.map (fun (_, _, b, _) -> b) }
    Library(sources, phrases)
