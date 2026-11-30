/// The word forge, from the app's side. When Claude wants a word no recording has, Remy
/// builds it from pieces of words it does have (corpus/forge.py), in the background, and
/// only keeps it if it passes an examination by independent listeners. An accepted
/// word is in the library for the next reply. This module queues the words, runs the forge,
/// and serves the review page: every attempt can be played and given a thumbs up or down,
/// and a thumbs-down takes the word out of use.
module Remy.Forge

open System
open System.Collections.Generic
open System.Diagnostics
open System.IO
open System.Text.Json
open System.Threading
open System.Threading.Tasks

let private script = Path.Combine(Path.GetDirectoryName(Path.GetFullPath Learner.ingestScript), "forge.py")

let private ensureTables =
    lazy (
        use con = Db.openConn ()
        Db.exec con
            """CREATE TABLE IF NOT EXISTS forged (word TEXT PRIMARY KEY, plan TEXT NOT NULL, exam TEXT NOT NULL, passed INTEGER NOT NULL,
               tried INTEGER NOT NULL DEFAULT 0, by_jev INTEGER NOT NULL DEFAULT 0, human INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')))""" []
        Db.exec con "CREATE TABLE IF NOT EXISTS forge_eval (id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (datetime('now')), report TEXT NOT NULL)" [])

/// Run `forge.py <args>` at low priority; its last line of output is JSON.
let private run (args: string list) (timeout: TimeSpan) : Task<string> =
    task {
        let psi = ProcessStartInfo("nice", RedirectStandardOutput = true, RedirectStandardError = true)
        for a in [ "-n"; "19"; Learner.python; script ] @ args do psi.ArgumentList.Add a
        psi.Environment["WHISPER_THREADS"] <- "4"
        psi.Environment["ALIGN_THREADS"] <- "4"
        use p = Process.Start psi
        Sprite.Background.register p.Id
        use _registered = { new IDisposable with member _.Dispose() = Sprite.Background.unregister p.Id }
        use cts = new CancellationTokenSource(timeout)
        let out = p.StandardOutput.ReadToEndAsync()
        let err = p.StandardError.ReadToEndAsync()
        let! _ =
            task {
                try
                    do! p.WaitForExitAsync(cts.Token)
                    return true
                with :? OperationCanceledException ->
                    try p.Kill true with _ -> ()
                    return false
            }
        let! o = out
        let! e = err
        for line in e.Split('\n') do
            if line.StartsWith "forge " then printfn "%s" line
        return o.Trim().Split('\n') |> Array.tryLast |> Option.defaultValue ""
    }

let private wordLike (w: string) = w.Length >= 4 && w.Length <= 18 && w |> Seq.forall (fun ch -> ch >= 'a' && ch <= 'z')

/// `knows`: whether the library already has the word. `reload`: pick up newly accepted words.
type Forger(knows: string -> bool, reload: unit -> unit) =
    do ensureTables.Force()
    let gate = obj ()
    let queue = Queue<string>()
    let queued = HashSet<string>()
    let mutable working : string list = []
    let mutable running = false

    let rec loop () : Task =
        task {
            let batch =
                lock gate (fun () ->
                    let b = [ for _ in 1 .. min 8 queue.Count -> queue.Dequeue() ]
                    working <- b
                    b)
            if batch.IsEmpty then lock gate (fun () -> running <- false) else
            try
                let! line = Sprite.keepAwake "remy-forge" (fun () -> run ("add" :: batch) (TimeSpan.FromMinutes 8.0))
                let made =
                    try
                        use doc = JsonDocument.Parse line
                        [ for w in doc.RootElement.GetProperty("forged").EnumerateArray() -> w.GetString() ]
                    with _ -> []
                if not made.IsEmpty then
                    printfn "Forge: Remy can now say %s" (String.Join(", ", made))
                    reload ()
            with e -> eprintfn $"forge: {e.Message}"
            lock gate (fun () -> (for w in batch do queued.Remove w |> ignore); working <- [])
            return! loop ()
        }

    /// Words Claude wanted and the library lacks: forge them in the background.
    member _.Wish(words: string list) =
        if File.Exists script then
            let start =
                lock gate (fun () ->
                    for w in words |> List.map (fun w -> w.ToLowerInvariant()) |> List.filter (fun w -> wordLike w && not (knows w)) do
                        if queued.Count < 40 && queued.Add w then queue.Enqueue w
                    if queue.Count > 0 && not running then (running <- true; true) else false)
            if start then Task.Run(fun () -> loop ()) |> ignore

    member _.Working = lock gate (fun () -> working)

    /// Check the examiner against real words and impostors (minutes of work); the report lands in forge_eval.
    member _.Evaluate() = Task.Run(fun () -> Sprite.keepAwake "remy-forge-eval" (fun () -> run [ "eval" ] (TimeSpan.FromMinutes 25.0)) :> Task) |> ignore

let private raw (json: string) = try JsonDocument.Parse(json).RootElement.Clone() |> box with _ -> null

/// Every word the forge has tried, newest first, with what each listener heard.
let list () =
    ensureTables.Force()
    use con = Db.openConn ()
    Db.query con "SELECT word, plan, exam, passed, tried, by_jev, human, at FROM forged ORDER BY at DESC LIMIT 200" [] (fun r ->
        {| word = r.GetString 0; plan = raw (r.GetString 1); exam = raw (r.GetString 2); passed = r.GetInt32 3 = 1
           tried = r.GetInt32 4; by_jev = r.GetInt32 5 = 1
           human = (if r.IsDBNull 6 then null else box (r.GetInt32 6 = 1)); at = r.GetString 7
           audio = $"/api/forged/{r.GetString 0}/audio" |})

let latestEval () =
    ensureTables.Force()
    use con = Db.openConn ()
    Db.query con "SELECT at, report FROM forge_eval ORDER BY id DESC LIMIT 1" [] (fun r -> {| at = r.GetString 0; report = raw (r.GetString 1) |})
    |> List.tryHead

/// The best attempt at a word, accepted or not (for the review page).
let audioPath (dataDir: string) (word: string) =
    if wordLike word then
        let f = Path.Combine(dataDir, "forge", word + ".mp3")
        if File.Exists f then Some f else None
    else None

/// A person's verdict. Thumbs-down takes the word out of the library; thumbs-up on an accepted word changes nothing.
/// Returns whether the library changed.
let vote (rawDir: string) (word: string) (good: bool) : bool =
    if not (wordLike word) then false else
    ensureTables.Force()
    use con = Db.openConn ()
    Db.exec con "UPDATE forged SET human = $h WHERE word = $w" [ "$h", box (if good then 1 else 0); "$w", box word ]
    if good then false else
    let sid = "fw-" + word
    let had = Db.query con "SELECT 1 FROM sources WHERE id = $s" [ "$s", box sid ] (fun _ -> ()) |> List.isEmpty |> not
    for table, col in [ "words", "source_id"; "energy", "source_id"; "sources", "id" ] do
        Db.exec con $"DELETE FROM {table} WHERE {col} = $s" [ "$s", box sid ]
    (try File.Delete(Path.Combine(rawDir, sid + ".mp3")) with _ -> ())
    had
