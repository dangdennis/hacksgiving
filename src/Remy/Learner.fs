/// Remy learns new words. Words Claude wanted but couldn't find go on a wishlist;
/// every so often a learner agent (Claude with Internet Archive tools) finds
/// public-domain LibriVox chapters likely to contain the most-wanted words, and
/// corpus/ingest.py downloads, transcribes and aligns them into the library.
module Remy.Learner

open System
open System.Collections.Generic
open System.Diagnostics
open System.IO
open System.Text.Json
open System.Threading
open System.Threading.Tasks
open Anthropic
open Anthropic.Models.Beta.Messages
open Remy.Corpus

let private envInt name (fallback: int) =
    match Environment.GetEnvironmentVariable name with
    | null | "" -> fallback
    | s -> match Int32.TryParse s with | true, v when v >= 0 -> v | _ -> fallback

let intervalMinutes = envInt "REMY_LEARN_INTERVAL_MINUTES" 2
let sectionsPerDay = envInt "REMY_LEARN_SECTIONS_PER_DAY" 12
let sectionsPerJob = envInt "REMY_LEARN_SECTIONS_PER_JOB" 2
let libraryMaxHours = envInt "REMY_LIBRARY_MAX_HOURS" 40
let maxTries = 3

// Proactive learning: when nobody's wishes are waiting, learn the most common
// English words Remy can't say yet, until a coverage target or diminishing returns.
let proactiveOn = (Environment.GetEnvironmentVariable "REMY_PROACTIVE" |> Option.ofObj |> Option.defaultValue "on") <> "off"
let targetTop1000 =
    match Double.TryParse(Environment.GetEnvironmentVariable "REMY_TARGET_TOP1000", Globalization.NumberStyles.Float, Globalization.CultureInfo.InvariantCulture) with
    | true, v when v > 0.0 && v <= 1.0 -> v
    | _ -> 0.85
let minNewWords = envInt "REMY_MIN_NEW_WORDS" 25
let proactivePerDay = envInt "REMY_PROACTIVE_PER_DAY" 6
let diminishingWindow = 3

/// The frequency list comes from web text: never go looking for these, or show them.
let notToLearn = set [ "shit"; "fuck"; "fucking"; "fucked"; "damn"; "hell"; "ass"; "sex"; "sexy"; "porn"; "bitch"; "crap"; "dick"; "pussy" ]

/// Of the `n` most common English words (common_words table), how many Remy can
/// say, and which it can't (most common first).
let coverage (lib: Library) (n: int) =
    use con = Db.openConn ()
    let common = Db.query con "SELECT word FROM common_words WHERE rank <= $n ORDER BY rank" [ "$n", box n ] (fun r -> r.GetString 0)
    let missing = common |> List.filter (lib.Knows >> not)
    common.Length, common.Length - missing.Length, missing

/// Chapters added today, all kinds or one kind (counted in the database, so restarts don't reset it).
let private addedToday (kind: string option) =
    use con = Db.openConn ()
    Db.query con "SELECT count(*) FROM ingests WHERE at >= date('now') AND ($k IS NULL OR kind = $k)"
        [ "$k", box (Option.toObj kind) ] (fun r -> r.GetInt32 0)
    |> List.head
let python = Environment.GetEnvironmentVariable "REMY_PYTHON" |> Option.ofObj |> Option.defaultValue "python3"
let ingestScript = Environment.GetEnvironmentVariable "REMY_INGEST" |> Option.ofObj |> Option.defaultValue "corpus/ingest.py"

/// The wishlist: the wishes table in data/remy.db.
/// status is wanted | learning | learned | gave_up.
type Wishlist() =
    do
        // a job interrupted by a restart leaves words marked "learning"
        use con = Db.openConn ()
        Db.exec con "UPDATE wishes SET status='wanted' WHERE status='learning'" []

    member _.Add(words: string list) =
        let words = words |> List.filter (fun w -> w.Length >= 2 && w.Length <= 20 && w |> Seq.forall (fun c -> Char.IsLetter c || c = '\''))
        if not words.IsEmpty then
            use con = Db.openConn ()
            let full = Db.query con "SELECT count(*) FROM wishes" [] (fun r -> r.GetInt64 0) |> List.head >= 2000L
            for w in words do
                if full then
                    Db.exec con "UPDATE wishes SET asked=asked+1, updated_at=datetime('now') WHERE word=$w" [ "$w", box w ]
                else
                    Db.exec con
                        "INSERT INTO wishes(word) VALUES ($w) ON CONFLICT(word) DO UPDATE SET asked=asked+1, updated_at=datetime('now')"
                        [ "$w", box w ]

    /// Most-wanted words still worth trying.
    member _.Next(n: int) =
        use con = Db.openConn ()
        Db.query con "SELECT word FROM wishes WHERE status='wanted' AND tries<$max ORDER BY asked DESC, updated_at DESC LIMIT $n"
            [ "$max", box maxTries; "$n", box n ] (fun r -> r.GetString 0)

    member _.Set(word: string, status: string, ?from: string, ?tried: bool) =
        use con = Db.openConn ()
        Db.exec con
            "UPDATE wishes SET status=$s, learned_from=coalesce($f, learned_from), tries=tries+$t, updated_at=datetime('now') WHERE word=$w"
            [ "$s", box status; "$f", box (Option.toObj from); "$t", box (if defaultArg tried false then 1 else 0); "$w", box word ]
        Db.exec con "UPDATE wishes SET status='gave_up' WHERE status='wanted' AND tries>=$max" [ "$max", box maxTries ]

    member _.Wanted(n: int) =
        use con = Db.openConn ()
        Db.query con "SELECT word, asked FROM wishes WHERE status='wanted' ORDER BY asked DESC, updated_at DESC LIMIT $n"
            [ "$n", box n ] (fun r -> {| word = r.GetString 0; asked = r.GetInt32 1 |})

    /// Record that `word` can now be said, from `sourceId`.
    member _.Learned(word: string, sourceId: string) =
        use con = Db.openConn ()
        Db.exec con "INSERT OR IGNORE INTO learned_words(word, source_id) VALUES ($w, $s)" [ "$w", box word; "$s", box sourceId ]

    member _.RecentlyLearned(n: int) =
        use con = Db.openConn ()
        Db.query con
            "SELECT lw.word, s.title FROM learned_words lw JOIN sources s ON s.id = lw.source_id ORDER BY lw.at DESC LIMIT $n"
            [ "$n", box n ] (fun r -> {| word = r.GetString 0; source = r.GetString 1 |})

// ---------- running corpus/ingest.py ----------

let private runIngest (args: string list) (timeout: TimeSpan) (kind: string) : Task<string> =
    task {
        // Low CPU priority, so transcription doesn't slow down replies.
        let psi = ProcessStartInfo("nice", RedirectStandardOutput = true, RedirectStandardError = true)
        for a in [ "-n"; "19"; python; ingestScript ] @ args do psi.ArgumentList.Add a
        psi.Environment["WHISPER_THREADS"] <- "4"
        psi.Environment["ALIGN_THREADS"] <- "4"
        psi.Environment["REMY_INGEST_KIND"] <- kind
        use p = Process.Start psi
        Sprite.Background.register p.Id
        use _registered = { new IDisposable with member _.Dispose() = Sprite.Background.unregister p.Id }
        use cts = new CancellationTokenSource(timeout)
        let out = p.StandardOutput.ReadToEndAsync()
        let err = p.StandardError.ReadToEndAsync()
        let! timedOut =
            task {
                try
                    do! p.WaitForExitAsync(cts.Token)
                    return false
                with :? OperationCanceledException ->
                    try p.Kill true with _ -> ()
                    return true
            }
        if timedOut then return """{"error": "timed out"}""" else
        let! o = out
        let! _ = err
        let line = o.Trim().Split('\n') |> Array.tryLast |> Option.defaultValue ""
        return if line.StartsWith "{" || line.StartsWith "[" then line else """{"error": "ingest produced no result"}"""
    }

// ---------- the learner agent ----------

let private systemPrompt = """You help Remy, a little robot that can only speak by splicing words from public-domain
LibriVox audiobook recordings, learn new words. You are given target words Remy has no recording of: either words
it wanted to say to someone, or common everyday words it should know.

Find LibriVox chapters likely to contain the target words, spoken naturally, and add them to Remy's library:
1. Use what you know of public-domain literature (pre-1930 books): which book, and which chapter, uses each word?
   For example "turkey" is in A Christmas Carol, Stave 5. Prefer chapters that would contain several targets.
   For words of machines, space and science (robot, rocket, computer, radar, atomic, planet, engine), think of
   public-domain science fiction: LibriVox's many "Short Science Fiction Collection" volumes (1950s magazine stories,
   10 to 40 minutes each), H. Beam Piper, Harry Harrison, early Philip K. Dick, Murray Leinster, H. G. Wells,
   Jules Verne, Edgar Rice Burroughs, and Karel Capek's R.U.R.
2. search_librivox for the book, then list_sections to see its chapters and their lengths.
3. add_section the most promising chapter. Prefer shorter chapters (under 30 minutes) and single-reader recordings.
   Each add takes a few minutes and reports which targets it contained. You can add at most the number of chapters
   given in the task. Don't add a chapter you're unsure about just to use the budget.
4. Old books have no modern words (internet, election, computer, airport, virus, online). For those, use Voice of
   America Learning English instead: list_voa shows recent episodes of a show (words, science, health, education, arts)
   by title; pick the episode whose title suggests the targets and add_voa it. Episodes are short (3 to 8 minutes),
   clearly read, and count against the same chapter budget.
Finish with a one-sentence summary of what you did."""

let private tools : BetaToolUnion list =
    [ BetaTool(
        Name = "search_librivox",
        Description = "Search LibriVox audiobooks on the Internet Archive. The query uses archive.org search syntax, e.g. title:(christmas carol) AND creator:(dickens). Returns up to 10 items.",
        Strict = true,
        InputSchema = Agent.inputSchema {| query = {| ``type`` = "string" |} |} [| "query" |])
      BetaTool(
        Name = "list_sections",
        Description = "List an audiobook's chapters (mp3 files) with titles and lengths in minutes.",
        Strict = true,
        InputSchema = Agent.inputSchema {| item = {| ``type`` = "string"; description = "Item identifier from search_librivox." |} |} [| "item" |])
      BetaTool(
        Name = "add_section",
        Description = "Download, transcribe and align one chapter into Remy's library. Slow (minutes). Reports which target words it contained and how many new words it added.",
        Strict = true,
        InputSchema = Agent.inputSchema {| item = {| ``type`` = "string" |}; file = {| ``type`` = "string"; description = "mp3 file name from list_sections." |} |} [| "item"; "file" |])
      BetaTool(
        Name = "list_voa",
        Description = "List recent Voice of America Learning English episodes of one show that are not yet in the library: title, minutes and mp3 url. Modern vocabulary, clearly read.",
        Strict = true,
        InputSchema = Agent.inputSchema {| show = {| ``type`` = "string"; enum = [| "words"; "science"; "health"; "education"; "arts" |] |} |} [| "show" |])
      BetaTool(
        Name = "add_voa",
        Description = "Download, transcribe and align one Voice of America episode into Remy's library (a few minutes). Refused if the story credits a news agency. Reports which target words it contained.",
        Strict = true,
        InputSchema = Agent.inputSchema {| show = {| ``type`` = "string" |}; url = {| ``type`` = "string"; description = "mp3 url from list_voa." |} |} [| "show"; "url" |]) ]
    |> List.map BetaToolUnion

type Learner(client: AnthropicClient, getLib: unit -> Library, reload: unit -> unit, wishes: Wishlist) =
    let mutable current: string list = []
    let mutable lastRun = DateTime.MinValue
    // Set when a visitor's question adds wishes: the Sprite is awake right then
    // (it sleeps when nobody is connected, freezing timers), so start promptly.
    let nudge = new SemaphoreSlim(0)
    let log (s: string) = printfn $"[learner] {s}"

    let libraryHours () = getLib().Recordings |> Array.sumBy (fun s -> if s.Words.Length = 0 then 0.0 else s.Words[s.Words.Length - 1].End) |> fun t -> t / 3600.0

    let knows (w: string) = not (getLib().Find([| w |], 1).IsEmpty)

    let runJob (kind: string) (targets: string list) (budget: int) =
        task {
            let mutable adds = 0
            let messages = List<BetaMessageParam>()
            let joined = String.Join(", ", targets)
            let ask =
                if kind = "proactive" then
                    $"Remy can't yet say these common everyday English words (most common first): {joined}. "
                    + "Find a chapter likely to contain as many of them as possible: everyday, conversational English, "
                    + "such as dialogue-heavy children's books, plays, letters, or early-1900s novels set at home or school. "
                    + $"You may add up to {budget} chapter(s)."
                else
                    $"Target words: {joined}. You may add up to {budget} chapter(s)."
            messages.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam ask)))
            let mutable fin = false
            let mutable step = 0
            while not fin && step < 16 && Usage.learnerMayRun () do
                step <- step + 1
                let! resp =
                    client.Beta.Messages.Create(
                        MessageCreateParams(
                            Model = Agent.model, MaxTokens = 16000L,
                            System = MessageCreateParamsSystem systemPrompt,
                            Messages = List.ofSeq messages, Tools = tools,
                            Thinking = BetaThinkingConfigParam(BetaThinkingConfigAdaptive()),
                            OutputConfig = BetaOutputConfig(Effort = Effort.Medium),
                            Betas = [ "server-side-fallback-2026-07-01" ],
                            Fallbacks = BetaFallbacksParam(Default()),
                            CacheControl = BetaCacheControlEphemeral()))
                Usage.record None "learner" Agent.model resp
                match resp.StopReason.Raw() with
                | "tool_use" ->
                    messages.Add(BetaMessageParam(BetaAssistantMessageParam(Content = BetaMessageContentParam(Agent.toParams resp))))
                    let results = List<BetaContentBlockParam>()
                    for b in resp.Content do
                        match b.TryPickToolUse() with
                        | true, tu ->
                            let arg (k: string) = match tu.Input.TryGetValue k with | true, v -> v.GetString() | _ -> ""
                            let! out =
                                match tu.Name with
                                | "search_librivox" -> runIngest [ "search"; arg "query" ] (TimeSpan.FromMinutes 2.0) kind
                                | "list_sections" -> runIngest [ "sections"; arg "item" ] (TimeSpan.FromMinutes 2.0) kind
                                | "list_voa" -> runIngest [ "voa-list"; arg "show" ] (TimeSpan.FromMinutes 2.0) kind
                                | "add_section" | "add_voa" when adds >= budget ->
                                    Task.FromResult """{"error": "chapter budget for this job is used up; finish now"}"""
                                | "add_voa" ->
                                    adds <- adds + 1
                                    let show, url = arg "show", arg "url"
                                    log $"adding VOA {show} / {url} ({kind}) for {joined}"
                                    task {
                                        let! r = runIngest ([ "voa-add"; show; url ] @ targets) (TimeSpan.FromMinutes 30.0) kind
                                        if not (r.Contains "\"error\"") then reload ()
                                        log $"added: {r.Substring(0, min 300 r.Length)}"
                                        return r
                                    }
                                | "add_section" ->
                                    adds <- adds + 1
                                    let item, file = arg "item", arg "file"
                                    log $"adding {item} / {file} ({kind}) for {joined}"
                                    task {
                                        let! r = runIngest ([ "add"; item; file ] @ targets) (TimeSpan.FromMinutes 60.0) kind
                                        if not (r.Contains "\"error\"") then reload ()
                                        log $"added: {r.Substring(0, min 300 r.Length)}"
                                        return r
                                    }
                                | other -> Task.FromResult $"{{\"error\": \"unknown tool {other}\"}}"
                            results.Add(BetaContentBlockParam(BetaToolResultBlockParam(ToolUseID = tu.ID, Content = BetaToolResultBlockParamContent out, IsError = out.StartsWith "{\"error\"")))
                        | _ -> ()
                    messages.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam results)))
                | "pause_turn" ->
                    messages.Add(BetaMessageParam(BetaAssistantMessageParam(Content = BetaMessageContentParam(Agent.toParams resp))))
                | other ->
                    log $"job finished ({other}): {Agent.finalText resp}"
                    fin <- true
        }

    /// Whether proactive learning should run now, and why not if not.
    let proactiveState () =
        let lib = getLib ()
        let total, known, _ = coverage lib 1000
        let share = if total = 0 then 1.0 else float known / float total
        let recent =
            use con = Db.openConn ()
            Db.query con "SELECT new_word_count FROM ingests WHERE kind = 'proactive' ORDER BY at DESC LIMIT $n"
                [ "$n", box diminishingWindow ] (fun r -> r.GetInt32 0)
        let state =
            if not proactiveOn then "off"
            elif total = 0 then "off"  // common_words not loaded
            elif share >= targetTop1000 then "paused_target"
            elif recent.Length = diminishingWindow && recent |> List.forall (fun n -> n < minNewWords) then "paused_diminishing"
            elif addedToday (Some "proactive") >= proactivePerDay then "paused_quota"
            else "on"
        {| state = state; coverage = Math.Round(share, 3); target = targetTop1000; min_new_words = minNewWords
           recent_new_words = recent; today = addedToday (Some "proactive"); per_day = proactivePerDay |}

    /// Common words to look for: missing from the library, most common first,
    /// skipping words that proactive jobs already failed to find `maxTries` times.
    let proactiveTargets () =
        let _, _, missing = coverage (getLib ()) 1000
        use con = Db.openConn ()
        let failed =
            Db.query con "SELECT word FROM proactive_tries WHERE tries >= $max" [ "$max", box maxTries ] (fun r -> r.GetString 0)
            |> set
        missing |> List.filter (fun w -> not (failed.Contains w) && not (notToLearn.Contains w)) |> List.truncate 12

    let afterProactive (targets: string list) =
        let lib = getLib ()
        use con = Db.openConn ()
        for w in targets do
            match lib.Find([| w |], 1) with
            | c :: _ -> wishes.Learned(w, c.Source.Id)
            | [] ->
                Db.exec con
                    "INSERT INTO proactive_tries(word, tries) VALUES ($w, 1) ON CONFLICT(word) DO UPDATE SET tries = tries + 1, updated_at = datetime('now')"
                    [ "$w", box w ]

    member _.ProactiveState() = proactiveState ()

    member _.Wish(words: string list) =
        match words |> List.filter (fun w -> not (knows w)) with
        | [] -> ()
        | ws ->
            wishes.Add ws
            if nudge.CurrentCount = 0 then nudge.Release() |> ignore

    member _.Status() =
        {| learning = current
           wanted = wishes.Wanted 8
           learned = wishes.RecentlyLearned 10
           vocabulary = getLib().VocabularySize
           recordings = getLib().Recordings.Length
           hours = Math.Round(libraryHours (), 1) |}

    /// Background loop: wake on new wishes or every minute (while the Sprite is
    /// awake), run a job at most every `intervalMinutes`. A job learns wished-for
    /// words first, then (budget allowing) one proactive chapter, all while
    /// holding the Sprite awake.
    member this.Run(ct: CancellationToken) : Task =
        task {
            log $"every {intervalMinutes} min, up to {sectionsPerDay} chapters/day ({proactivePerDay} proactive), library cap {libraryMaxHours} h; proactive target {targetTop1000:P0} of top 1,000 words"
            while not ct.IsCancellationRequested do
                try
                    let! nudged = nudge.WaitAsync(TimeSpan.FromMinutes 1.0, ct)
                    // let the reply that raised the wishes finish adding them first
                    if nudged then do! Task.Delay(TimeSpan.FromSeconds 5.0, ct)
                    let budget () = min sectionsPerJob (sectionsPerDay - addedToday None)
                    let due = DateTime.UtcNow - lastRun >= TimeSpan.FromMinutes(float intervalMinutes)
                    if due && budget () > 0 && libraryHours () < float libraryMaxHours && Usage.learnerMayRun () then
                        // drop words learned in the meantime
                        for w in wishes.Next 50 do if knows w then wishes.Set(w, "learned")
                        let wished = wishes.Next 5
                        if not wished.IsEmpty || (proactiveState ()).state = "on" then
                            lastRun <- DateTime.UtcNow
                            // keep the Sprite awake for the whole job, or transcription freezes when nobody's connected
                            do! Sprite.keepAwake "remy-learner" (fun () ->
                                task {
                                    if not wished.IsEmpty then
                                        current <- wished
                                        for w in wished do wishes.Set(w, "learning")
                                        let joined = String.Join(", ", wished)
                                        log $"learning {joined}"
                                        try
                                            try
                                                do! runJob "wish" wished (budget ())
                                            with e -> log $"job failed: {e.Message}"
                                        finally
                                            let lib = getLib ()
                                            for w in wished do
                                                match lib.Find([| w |], 1) with
                                                | c :: _ ->
                                                    wishes.Set(w, "learned", c.Source.Title)
                                                    wishes.Learned(w, c.Source.Id)
                                                | [] -> wishes.Set(w, "wanted", tried = true)
                                            current <- []
                                    let ps = proactiveState ()
                                    if ps.state = "on" && budget () > 0 && libraryHours () < float libraryMaxHours then
                                        match proactiveTargets () with
                                        | [] -> ()
                                        | targets ->
                                            current <- targets
                                            let joined = String.Join(", ", targets)
                                            log $"proactive (coverage {ps.coverage:P0} of target {ps.target:P0}): {joined}"
                                            try
                                                try
                                                    do! runJob "proactive" targets 1
                                                with e -> log $"proactive job failed: {e.Message}"
                                            finally
                                                afterProactive targets
                                                current <- []
                                    elif ps.state <> "on" then
                                        log $"proactive learning {ps.state}"
                                })
                with
                | :? OperationCanceledException -> ()
                | e -> log $"loop error: {e.Message}"
        }
