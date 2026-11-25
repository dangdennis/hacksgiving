/// Remy's memory of each visitor: the conversations table in data/remy.db.
/// A visitor's browser keeps its session id, so returning visitors continue
/// where they left off, even after restarts. "Forget me" deletes it all, and
/// conversations idle for 30 days are deleted.
module Remy.Memory

open System
open System.Collections.Generic
open System.Text.Json
open Anthropic.Models.Beta.Messages

/// Session ids are server-issued 32-hex-digit strings; reject anything else.
let validSession (sid: string) =
    not (String.IsNullOrEmpty sid) && sid.Length = 32 && sid |> Seq.forall Uri.IsHexDigit

type Turn = { Turn: int; Question: string; Caption: string; ClipIds: string list; Mood: string }

let keepTurns = 10

let recall (accountId: int64) (sid: string) : Turn list =
    use con = Db.openConn ()
    Db.query con
        "SELECT turn, question, caption, clips, coalesce(mood, '') FROM conversations WHERE session_id = $s AND account_id = $a ORDER BY turn DESC LIMIT $n"
        [ "$s", box sid; "$a", box accountId; "$n", box keepTurns ]
        (fun r -> { Turn = r.GetInt32 0; Question = r.GetString 1; Caption = r.GetString 2
                    ClipIds = JsonSerializer.Deserialize<string list>(r.GetString 3); Mood = r.GetString 4 })
    |> List.rev

let remember (accountId: int64) (sid: string) (question: string) (caption: string) (clipIds: string list) (mood: string) =
    use con = Db.openConn ()
    Db.exec con
        """INSERT INTO conversations(session_id, account_id, turn, question, caption, clips, mood)
           VALUES ($s, $a, (SELECT coalesce(max(turn), 0) + 1 FROM conversations WHERE session_id = $s), $q, $c, $cl, $m)"""
        [ "$s", box sid; "$a", box accountId; "$q", box question; "$c", box caption; "$cl", box (JsonSerializer.Serialize clipIds); "$m", box mood ]

let forget (accountId: int64) (sid: string) =
    use con = Db.openConn ()
    Db.exec con "DELETE FROM conversations WHERE session_id = $s AND account_id = $a" [ "$s", box sid; "$a", box accountId ]

/// Delete conversations nobody has continued for 30 days.
let purge () =
    use con = Db.openConn ()
    Db.exec con
        "DELETE FROM conversations WHERE session_id IN (SELECT session_id FROM conversations GROUP BY session_id HAVING max(at) < datetime('now', '-30 days'))"
        []

/// Rebuild Claude's conversation history from saved turns (plain text, like the
/// in-memory history: the question, then Remy's JSON reply).
let toHistory (turns: Turn list) =
    let h = List<BetaMessageParam>()
    for t in turns do
        h.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam t.Question)))
        let reply = JsonSerializer.Serialize {| intended = t.Caption; clips = t.ClipIds |}
        h.Add(BetaMessageParam(BetaAssistantMessageParam(Content = BetaMessageContentParam reply)))
    h
