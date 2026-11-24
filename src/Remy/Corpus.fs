/// The clip library: every word Whisper heard in the source recordings, with
/// timestamps. Any run of consecutive words in one recording is a usable clip.
module Remy.Corpus

open System
open System.Collections.Generic
open System.IO
open System.Text.Json
open System.Text.RegularExpressions

type Word = { Text: string; Norm: string; Start: float; End: float; Prob: float }

type Source = { Id: string; Title: string; License: string; Words: Word[] }

/// A clip is words [First..Last] (inclusive) of one source. Id format: "src:first-last".
type Clip =
    { Source: Source; First: int; Last: int }
    member c.Id = $"{c.Source.Id}:{c.First}-{c.Last}"
    member c.Text = c.Source.Words[c.First..c.Last] |> Array.map _.Text |> String.concat " "
    member c.Start = c.Source.Words[c.First].Start
    member c.End = c.Source.Words[c.Last].End
    member c.Confidence = c.Source.Words[c.First..c.Last] |> Array.averageBy _.Prob
    member c.IsSingleWord = c.First = c.Last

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

type Library(sources: Source[]) =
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
            // For single words, longer (stressed) recordings are much easier to hear.
            |> List.sortByDescending (fun c ->
                if c.IsSingleWord then c.Confidence * min 1.0 ((c.End - c.Start) / 0.45) else c.Confidence)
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
                        yield clipCost len toks[i] + rest, Choice1Of2 c :: parts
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

let load (wordsDir: string) =
    let sources =
        Directory.GetFiles(wordsDir, "*.json")
        |> Array.sort
        |> Array.map (fun path ->
            use doc = JsonDocument.Parse(File.ReadAllText path)
            let r = doc.RootElement
            let words =
                [| for w in r.GetProperty("words").EnumerateArray() do
                    let text = w.GetProperty("w").GetString()
                    { Text = text
                      Norm = tokenize text |> String.concat ""
                      Start = w.GetProperty("s").GetDouble()
                      End = w.GetProperty("e").GetDouble()
                      Prob = w.GetProperty("p").GetDouble() } |]
            { Id = r.GetProperty("id").GetString()
              Title = r.GetProperty("title").GetString()
              License = r.GetProperty("license").GetString()
              Words = words })
    Library sources
