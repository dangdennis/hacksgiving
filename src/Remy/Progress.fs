/// What Remy is doing right now, for the page to show while a reply or a call-in
/// is being made ("Searching the tapes for…", "Found it in…"). The page picks a
/// random id, sends it with the request, and polls GET /api/progress/<id>.
/// Only the signed-in account that started it can read it; entries are dropped
/// after 10 minutes and never stored.
module Remy.Progress

open System
open System.Collections.Concurrent

type private Entry = { Owner: int64; Lines: ResizeArray<string>; Started: DateTime; mutable Done: bool }

let private entries = ConcurrentDictionary<string, Entry>()

let valid (id: string) =
    not (isNull id) && id.Length >= 16 && id.Length <= 64 && id |> Seq.forall (fun c -> Char.IsAsciiLetterOrDigit c || c = '-')

let private purge () =
    for KeyValue (k, e) in entries do
        if DateTime.UtcNow - e.Started > TimeSpan.FromMinutes 10.0 then entries.TryRemove k |> ignore

/// Start tracking; returns the function that reports a step (a no-op for a missing or bad id).
let start (owner: int64) (id: string) : string -> unit =
    if not (valid id) then ignore else
    purge ()
    let e = { Owner = owner; Lines = ResizeArray(); Started = DateTime.UtcNow; Done = false }
    entries[id] <- e
    fun (line: string) ->
        let line = if line.Length > 160 then line.Substring(0, 157) + "…" else line
        lock e.Lines (fun () -> if e.Lines.Count < 80 then e.Lines.Add line)

let finish (id: string) =
    if valid id then
        match entries.TryGetValue id with
        | true, e -> e.Done <- true
        | _ -> ()

/// Steps after the first `since`, and whether the work is done. None: unknown id or not the owner's.
let read (owner: int64) (id: string) (since: int) =
    match entries.TryGetValue(if isNull id then "" else id) with
    | true, e when e.Owner = owner ->
        let lines = lock e.Lines (fun () -> e.Lines |> Seq.skip (max 0 (min since e.Lines.Count)) |> List.ofSeq)
        Some(lines, e.Done)
    | _ -> None

/// Shorten a quote for a progress line.
let quote (s: string) =
    let s = (if isNull s then "" else s).Trim()
    "“" + (if s.Length > 70 then s.Substring(0, 67) + "…" else s) + "”"
