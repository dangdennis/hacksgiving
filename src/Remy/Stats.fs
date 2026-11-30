/// "Do we have enough audio?" Three measures, from data/remy.db:
///  1. coverage: what share of the most common English words Remy can say;
///  2. effort: how hard Claude has to work per reply (rewording attempts, missing
///     words, single-word clips), over recent replies;
///  3. diminishing returns: new words each learned chapter added.
module Remy.Stats

open System
open Remy.Corpus

let record (reply: Agent.Reply) (seconds: float) =
    let outcome =
        match reply.Note with
        | Some "refusal" -> "refusal"
        | Some "step limit" -> "step_limit"
        | Some n when n.StartsWith "stop_reason" -> "error"
        | _ -> if reply.Clips.IsEmpty && reply.Sound = "" then "error" else "spoke"
    try
        use con = Db.openConn ()
        Db.exec con
            """INSERT INTO replies(outcome, steps, cover_calls, missing_first, missing_total, clips, single_clips, seconds)
               VALUES ($o, $st, $cc, $mf, $mt, $c, $sc, $sec)"""
            [ "$o", box outcome
              "$st", box reply.Effort.Steps
              "$cc", box reply.Effort.CoverCalls
              "$mf", (match reply.Effort.MissingFirst with Some m -> box m | None -> null)
              "$mt", box reply.Effort.MissingTotal
              "$c", box reply.Clips.Length
              "$sc", box (reply.Clips |> List.filter _.IsSingleWord |> List.length)
              "$sec", box (Math.Round(seconds, 1)) ]
    with e -> eprintfn $"stats: could not record reply: {e.Message}"

let private notForDisplay = Learner.notToLearn

let private avgOrNull (v: obj) = if v = box DBNull.Value || isNull v then null else box (Math.Round(Convert.ToDouble v, 2))

/// Claude spend: totals only (the stats page is public; per-account detail is in deploy/invites.py list).
let private spend () =
    use con = Db.openConn ()
    let one sql = Db.query con sql [] (fun r -> if r.IsDBNull 0 then 0.0 else r.GetDouble 0) |> List.head
    let replyCost7 = one "SELECT sum(cost_usd) FROM usage WHERE kind = 'reply' AND at >= datetime('now', '-7 days')"
    let replies7 = one "SELECT count(*) FROM replies WHERE at >= datetime('now', '-7 days')"
    {| today_usd = Math.Round(Usage.spentToday (), 3)
       daily_usd = Usage.dailyUsd
       learner_today_usd = Math.Round(Usage.learnerSpentToday (), 3)
       learner_daily_usd = Usage.learnerDailyUsd
       per_reply_usd = (if replies7 > 0.0 then box (Math.Round(replyCost7 / replies7, 3)) else null) |}

let compute (lib: Library) (proactive: obj) =
    use con = Db.openConn ()
    let common = Db.query con "SELECT word FROM common_words ORDER BY rank" [] (fun r -> r.GetString 0) |> Array.ofList
    let coverage =
        [ for n in [ 100; 500; 1000; 3000 ] do
            if common.Length >= n then
                let known = common[.. n - 1] |> Array.filter lib.Knows |> Array.length
                yield {| top = n; known = known; share = Math.Round(float known / float n, 3) |} ]
    let missingCommon =
        if common.Length >= 1000 then common[..999] |> Array.filter (fun w -> not (lib.Knows w) && not (notForDisplay.Contains w)) |> Array.truncate 24 else [||]

    let window = 100
    let effort =
        Db.query con
            """SELECT count(*), avg(missing_first = 0), avg(missing_first), avg(cover_calls),
                      CAST(sum(single_clips) AS REAL) / nullif(sum(clips), 0), avg(clips), avg(seconds)
               FROM (SELECT * FROM replies WHERE outcome = 'spoke' ORDER BY id DESC LIMIT $n)"""
            [ "$n", box window ]
            (fun r ->
                let v i = if r.IsDBNull i then null else r.GetValue i
                {| replies = r.GetInt64 0
                   first_try_share = avgOrNull (v 1)        // replies whose first draft had no missing words
                   missing_first_avg = avgOrNull (v 2)
                   attempts_avg = avgOrNull (v 3)          // cover_text calls per reply
                   single_clip_share = avgOrNull (v 4)
                   clips_avg = avgOrNull (v 5)
                   seconds_avg = avgOrNull (v 6) |})
        |> List.head
    let totalReplies = Db.query con "SELECT count(*) FROM replies" [] (fun r -> r.GetInt64 0) |> List.head

    let chapters =
        Db.query con
            """SELECT s.title, s.minutes, i.new_word_count, i.found, i.at, i.kind
               FROM ingests i JOIN sources s ON s.id = i.source_id ORDER BY i.at"""
            []
            (fun r ->
                {| title = r.GetString 0
                   minutes = (if r.IsDBNull 1 then Nullable() else Nullable(r.GetDouble 1))
                   new_words = r.GetInt32 2
                   found = Text.Json.JsonSerializer.Deserialize<string[]>(r.GetString 3)
                   at = r.GetString 4
                   kind = r.GetString 5 |})

    let hours = lib.Recordings |> Array.sumBy (fun s -> if s.Words.Length = 0 then 0.0 else s.Words[s.Words.Length - 1].End) |> fun t -> t / 3600.0
    {| library = {| recordings = lib.Recordings.Length; words = lib.WordCount; vocabulary = lib.VocabularySize; hours = Math.Round(hours, 1) |}
       coverage = coverage
       missing_common = missingCommon
       effort = {| effort with window = window; total_replies = totalReplies |}
       chapters = chapters
       proactive = proactive
       spend = spend () |}
