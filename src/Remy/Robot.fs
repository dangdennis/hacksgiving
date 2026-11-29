/// Each account gets its own robot, generated in the browser (wwwroot/robot.js)
/// from this description. Every part maps to something real:
///  - gears: the recordings this account's replies have drawn on, sized by how
///    much speech came from each (new accounts: the library's biggest recordings);
///  - taught: words this account wished for that Remy has since learned.
/// Colours are stable per recording, so the same voice is the same gear everywhere.
module Remy.Robot

open System
open Remy.Corpus

/// Stable string hash (FNV-1a), for seeds and colours.
let hash (s: string) =
    let mutable h = 2166136261u
    for ch in s do h <- (h ^^^ uint32 ch) * 16777619u
    int (h &&& 0x7fffffffu)

/// Each robot is born with a temperament, picked by its seed: it colours how Claude words that robot's replies.
let private tempers =
    [| "grumpy", "Grumpy", "short, dry and a little put-upon; it grumbles mildly but always helps"
       "theatrical", "Theatrical", "grand and dramatic; it loves a flourish, a big word and a line from the stage"
       "shy", "Shy", "gentle, brief and a touch hesitant; it warms up as it goes"
       "cheerful", "Cheerful", "bright and eager; it is delighted to be asked anything"
       "deadpan", "Deadpan", "flat, literal and wry; it understates everything"
       "wistful", "Wistful", "reflective and fond of old sayings; everything reminds it of something" |]
let temper (seed: int) = let (k, n, _) = tempers[(seed / 7) % tempers.Length] in {| key = k; name = n |}
/// A line for Claude's instructions when it speaks as the robot with this seed.
let temperGuidance (seed: int) =
    let (_, n, d) = tempers[(seed / 7) % tempers.Length]
    $"\n\nThis particular Remy has its own temperament. It is {n.ToLowerInvariant()}: {d}. Let that colour the wording you choose and the voices you favour, but never at the cost of answering the question."

/// A recording's colour on the robot (hue, 0-359).
let hue (sourceId: string) = hash ("gear:" + sourceId) % 360

/// Short display name for a recording: "A Christmas Carol" rather than its full chapter title.
let shortName (title: string) = (title.Split([| ','; ':'; '(' |], 2)[0]).Trim()

let private clipWords (clipId: string) =
    // "src:first-last" -> (src, words)
    let i = clipId.LastIndexOf ':'
    if i < 0 then None else
    match clipId.Substring(i + 1).Split('-') with
    | [| a; b |] ->
        match Int32.TryParse a, Int32.TryParse b with
        | (true, x), (true, y) when y >= x -> Some(clipId.Substring(0, i), y - x + 1)
        | _ -> None
    | _ -> None

let private gear (lib: Library) (sourceId: string) (weight: float) =
    match lib.Recordings |> Array.tryFind (fun s -> s.Id = sourceId) with
    | Some s -> Some {| source = s.Id; name = shortName s.Title; title = s.Title; hue = hue s.Id; weight = Math.Round(weight, 3) |}
    | None -> None

/// Up to 8 gears from (source, amount) pairs, topped up from the library's biggest recordings.
let private gears (lib: Library) (used: (string * float) list) =
    let total = used |> List.sumBy snd |> max 1.0
    let fromUse = used |> List.sortByDescending snd |> List.truncate 8 |> List.choose (fun (s, n) -> gear lib s (n / total))
    let fill =
        lib.Recordings |> Array.sortByDescending _.Words.Length
        |> Array.filter (fun s -> fromUse |> List.forall (fun g -> g.source <> s.Id))
        |> Array.truncate (max 0 (4 - fromUse.Length))
        |> Array.choose (fun s -> gear lib s.Id 0.05) |> List.ofArray
    fromUse @ fill

/// The robot for a signed-in account.
let rec forAccount (lib: Library) (acct: Auth.Account) = forId lib acct.Id

and private forId (lib: Library) (accountId: int64) =
    use con = Db.openConn ()
    let used =
        Db.query con "SELECT clips FROM conversations WHERE account_id = $a ORDER BY at DESC LIMIT 200" [ "$a", box accountId ]
            (fun r -> Text.Json.JsonSerializer.Deserialize<string list>(r.GetString 0))
        |> List.concat |> List.choose clipWords
        |> List.groupBy fst |> List.map (fun (s, xs) -> s, xs |> List.sumBy snd |> float)
    let taught =
        Db.query con
            """SELECT DISTINCT lw.word FROM learned_words lw JOIN wish_askers wa ON wa.word = lw.word
               WHERE wa.account_id = $a ORDER BY lw.at DESC LIMIT 12"""
            [ "$a", box accountId ] (fun r -> r.GetString 0)
    let replies = Db.query con "SELECT COUNT(*) FROM conversations WHERE account_id = $a" [ "$a", box accountId ] (fun r -> r.GetInt32 0) |> List.head
    let seed = hash $"account:{accountId}"
    {| seed = seed; gears = gears lib used; taught = taught; replies = replies; temper = temper seed |}

/// Every account's robot, for the gallery. No labels or codes: a robot is known only by its seed.
let all (lib: Library) =
    let ids =
        use con = Db.openConn ()
        Db.query con "SELECT id FROM accounts WHERE revoked_at IS NULL ORDER BY id LIMIT 60" [] (fun r -> r.GetInt64 0)
    ids |> List.map (forId lib)

/// The robot on a shared reply's page: seeded by the share, gears from the reply itself.
let forShare (lib: Library) (shareId: string) (timeline: Render.Segment' list) =
    let used =
        timeline |> List.filter (fun s -> s.Kind = "speech")
        |> List.groupBy _.Source |> List.map (fun (s, xs) -> s, xs |> List.sumBy (fun x -> x.End - x.Start))
    let seed = hash $"share:{shareId}"
    {| seed = seed; gears = gears lib used; taught = List.empty<string>; replies = 0; temper = temper seed |}

/// Remember who wished for which words, so their robot can show what they taught Remy.
let noteWishes (accountId: int64) (words: string list) =
    if not words.IsEmpty then
        use con = Db.openConn ()
        for w in words |> List.distinct |> List.truncate 20 do
            Db.exec con "INSERT OR IGNORE INTO wish_askers(word, account_id) VALUES ($w, $a)" [ "$w", box w; "$a", box accountId ]
