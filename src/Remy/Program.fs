module Remy.Program

open System
open System.Collections.Concurrent
open System.IO
open System.Threading
open Microsoft.AspNetCore.Builder
open Microsoft.AspNetCore.Http
open Anthropic
open Anthropic.Models.Beta.Messages
open Remy.Corpus

[<CLIMutable>]
/// progress_id: a random id the page picks, to follow the work at /api/progress/<id>.
type AskIn = { message: string; session_id: string; progress_id: string }

[<CLIMutable>]
type SignInIn = { code: string; name: string; password: string }

[<CLIMutable>]
type CallIn = { message: string; progress_id: string }

[<CLIMutable>]
type VoteIn = { good: bool }

[<CLIMutable>]
/// image: an optional JPEG data URL, the card for link previews (drawn in the sharer's browser).
type ShareIn = { reply_id: string; include_question: bool; image: string }

/// A reply kept briefly in memory so the visitor can choose to share it.
type Recent = { Question: string option; Caption: string; Clips: Share.ClipInfo list; Mp3: byte[]; Timeline: Render.Segment' list; Mood: string }

/// Typed text without control characters, trimmed.
let cleanText (s: string) =
    (if isNull s then "" else String(s.ToCharArray() |> Array.filter (fun ch -> not (Char.IsControl ch) || ch = ' '))).Trim()

let env name fallback = Environment.GetEnvironmentVariable name |> Option.ofObj |> Option.defaultValue fallback

[<EntryPoint>]
let main args =
    let dataDir = env "REMY_DATA" (Path.Combine(Directory.GetCurrentDirectory(), "data"))
    let rawDir = Path.Combine(dataDir, "raw")
    Db.path <- Path.Combine(dataDir, "remy.db")
    // The library is swapped for a fresh one whenever Remy learns new recordings.
    let mutable library = Corpus.load rawDir
    let currentLib () = Volatile.Read &library
    let reload () =
        let fresh = Corpus.load rawDir
        Volatile.Write(&library, fresh)
        printfn $"Reloaded library: {fresh.Recordings.Length} recordings, {fresh.VocabularySize} distinct words, {fresh.PhraseCount} phrases."
    printfn $"Loaded {currentLib().Recordings.Length} recordings, {currentLib().WordCount} words, {currentLib().VocabularySize} distinct."

    // On a Sprite, REMY_ANTHROPIC_BASE_URL points at the Sprites connector gateway,
    // which adds the API key itself; locally, ANTHROPIC_API_KEY is used.
    let client =
        match Environment.GetEnvironmentVariable "REMY_ANTHROPIC_BASE_URL" with
        | null | "" -> new AnthropicClient()
        | url -> new AnthropicClient(BaseUrl = url, ApiKey = "via-sprites-connector")

    // Meaning search: Claude's queries are embedded by the speech service (corpus/stt_server.py /embed).
    let embedHttp = new Net.Http.HttpClient(Timeout = TimeSpan.FromSeconds 10.0)
    let embedQuery (text: string) : Threading.Tasks.Task<float32[] option> =
        task {
            try
                let body = Text.Json.JsonSerializer.Serialize {| texts = [| text |] |}
                use content = new Net.Http.StringContent(body, Text.Encoding.UTF8, "application/json")
                use! r = embedHttp.PostAsync(env "REMY_STT_URL" "http://127.0.0.1:8081" + "/embed", content)
                if not r.IsSuccessStatusCode then return None else
                let! json = r.Content.ReadAsStringAsync()
                use doc = Text.Json.JsonDocument.Parse json
                let v = doc.RootElement.GetProperty("vectors")[0]
                return Some [| for x in v.EnumerateArray() -> float32 (x.GetDouble()) |]
            with e ->
                eprintfn $"embed: {e.Message}"
                return None
        }

    let sessions = ConcurrentDictionary<string, Collections.Generic.List<BetaMessageParam> * SemaphoreSlim>()
    let recent = ConcurrentDictionary<string, Recent>()
    /// Keep a reply for playback and sharing; returns its id. Memory stays bounded:
    /// older replies are dropped once the cache is full (shared ones live in remy.db).
    let store (r: Recent) =
        if recent.Count > 300 then
            for k in Seq.truncate 100 recent.Keys |> Array.ofSeq do recent.TryRemove k |> ignore
        let id = Guid.NewGuid().ToString("N")
        recent[id] <- r
        id
    let clipInfo (clips: Clip list) = clips |> List.map (fun c -> { Share.text = c.Text; Share.source = c.Source.Title })

    let learner = Learner.Learner(client, currentLib, reload, Learner.Wishlist())
    // words no recording has are built from pieces of other words, in the background (Forge.fs)
    let forger = Forge.Forger((fun w -> currentLib().Knows w), reload)
    let radio = Radio.Station(client, currentLib, rawDir, embedQuery, learner.Wish)

    let builder = WebApplication.CreateBuilder(args)
    RateLimits.add builder.Services
    let app = builder.Build()
    // Pages and scripts are always checked against the server before a cached copy is used (a cheap "not modified"
    // when unchanged), so a browser never mixes a new page with an old script.
    app.UseDefaultFiles().UseStaticFiles(StaticFileOptions(OnPrepareResponse = Action<Microsoft.AspNetCore.StaticFiles.StaticFileResponseContext>(fun ctx -> ctx.Context.Response.Headers["Cache-Control"] <- Microsoft.Extensions.Primitives.StringValues "no-cache"))) |> ignore
    app.UseRateLimiter() |> ignore
    printfn $"Limits: {RateLimits.askPerHour} questions/hour per visitor, {RateLimits.askPerDayTotal}/day in total, {RateLimits.sayPerMinute} repeats/minute per visitor."

    // Log once which proxy header carries the visitor address (to confirm rate limiting keys on visitors).
    let mutable loggedHeaders = false
    app.Use(Func<HttpContext, RequestDelegate, Threading.Tasks.Task>(fun ctx next ->
        if not loggedHeaders && ctx.Request.Path.StartsWithSegments(PathString "/api") then
            loggedHeaders <- true
            let names = ctx.Request.Headers.Keys |> Seq.filter (fun k -> k.StartsWith("X-", StringComparison.OrdinalIgnoreCase) || k.StartsWith("Fly-", StringComparison.OrdinalIgnoreCase))
            printfn "Proxy headers: %s; peer: %O" (String.Join(", ", names)) ctx.Connection.RemoteIpAddress
        next.Invoke ctx)) |> ignore

    Memory.purge ()

    // Daily database backup (data/backups/remy-YYYY-MM-DD.db, last 7 kept). Checked
    // every 30 minutes while the Sprite is awake; it sleeps when idle, so "nightly"
    // means the first time it's awake each day.
    let backupDir = Path.Combine(dataDir, "backups")
    let backup () =
        try
            Directory.CreateDirectory backupDir |> ignore
            let target = Path.Combine(backupDir, $"""remy-{DateTime.UtcNow:``yyyy-MM-dd``}.db""")
            if not (File.Exists target) then
                use con = Db.openConn ()
                Db.exec con "VACUUM INTO $p" [ "$p", box target ]
                let all = Directory.GetFiles(backupDir, "remy-*.db") |> Array.sortDescending
                for old in all |> Array.indexed |> Array.filter (fun (i, _) -> i >= 7) |> Array.map snd do File.Delete old
                printfn $"Backed up the database to {target}"
        with e -> eprintfn $"backup failed: {e.Message}"
    let backups = new Threading.PeriodicTimer(TimeSpan.FromMinutes 30.0)
    backup ()
    task { while! backups.WaitForNextTickAsync() do backup () } |> ignore

    if env "REMY_LEARN" "on" <> "off" then
        learner.Run(app.Lifetime.ApplicationStopping) |> ignore

    if env "REMY_DEV" "" = "1" then
        app.MapGet("/api/dev/meaning", Func<string, Threading.Tasks.Task<IResult>>(fun q ->
            task {
                match! embedQuery q with
                | None -> return Results.Problem "embedding unavailable"
                | Some v ->
                    let clock = Diagnostics.Stopwatch.StartNew()
                    let hits = currentLib().Meaning(v, 5)
                    let ms = clock.Elapsed.TotalMilliseconds
                    return Results.Ok {| ms = Math.Round(ms, 2); phrases = currentLib().PhraseCount
                                         hits = hits |> List.map (fun (c, sc) -> {| text = c.Text; score = Math.Round(float sc, 2); clip = c.Id |}) |}
            })) |> ignore
        app.MapGet("/api/dev/news", Func<Threading.Tasks.Task<obj>>(fun () -> task { let! h = News.fetch () in return box h })) |> ignore
        // the same words in each host's own voices, joined as on air
        app.MapGet("/api/dev/voices", Func<string, Threading.Tasks.Task<IResult>>(fun text ->
            task {
                let lib = currentLib ()
                let parts = ResizeArray<Render.Part>()
                for h in Radio.remy :: Radio.hosts do
                    let clips = (Radio.voiceOf lib h).Cover text |> List.choose (function Choice1Of2 c -> Some c | _ -> None)
                    if not clips.IsEmpty then
                        let! mp3, tl = Render.render rawDir clips (Some h.Bias)
                        parts.Add { Mp3 = mp3; Timeline = tl; Colour = h.Colour }
                let! mp3, timeline, spans = Render.join (List.ofSeq parts) 0.35
                return if env "REMY_DEV_JSON" "" = "1" then Results.Ok {| spans = spans; timeline = timeline |} else Results.File(mp3, "audio/mpeg")
            })) |> ignore
        app.MapGet("/api/dev/sounds", Func<int, Threading.Tasks.Task<IResult>>(fun variant ->
            task { let! mp3 = Render.palette variant in return Results.File(mp3, "audio/mpeg") })) |> ignore

    app.MapGet("/healthz", Func<obj>(fun () -> {| ok = true; recordings = currentLib().Recordings.Length; words = currentLib().WordCount |})) |> ignore
    app.MapGet("/api/stats", Func<obj>(fun () -> box (Stats.compute (currentLib ()) (box (learner.ProactiveState()))))) |> ignore
    app.MapGet("/api/learning", Func<obj>(fun () -> box (learner.Status()))) |> ignore

    // ---- the word forge: words built from pieces, and the review of them (Forge.fs) ----
    app.MapGet("/api/forged", Func<obj>(fun () ->
        box {| working = forger.Working; words = Forge.list ()
               evaluation = (match Forge.latestEval () with Some e -> box e | None -> null) |})) |> ignore
    app.MapGet("/api/forged/{word}/audio", Func<string, IResult>(fun word ->
        match Forge.audioPath dataDir word with
        | Some f -> Results.File(f, "audio/mpeg")
        | None -> Results.NotFound())) |> ignore

    app.MapGet("/api/sources", Func<obj>(fun () ->
        currentLib().Recordings |> Array.map (fun s -> {| id = s.Id; title = s.Title; license = s.License; words = s.Words.Length |}) |> box)) |> ignore

    // ---- sign-in (invite codes) ----
    let needSignIn () = Results.Json({| error = "Sign in first."; signin = true |}, statusCode = 401)
    app.MapPost("/api/signin", Func<SignInIn, HttpContext, IResult>(fun body ctx ->
        let byCode = not (String.IsNullOrWhiteSpace body.code)
        match (if byCode then Auth.signIn body.code else Auth.signInUser body.name body.password) with
        | Some (acct, token) ->
            Auth.setCookie ctx token
            Results.Ok {| signed_in = true; label = acct.Label |}
        | None -> Results.Json({| error = (if byCode then "That invite code didn't work." else "That name and password didn't match.") |}, statusCode = 401))).RequireRateLimiting("signin") |> ignore
    // Registration: the first REMY_MAX_USERS people (50) may make an account; at most 3 a day from one address.
    let registered = ConcurrentDictionary<string, int>()
    let lastWasSound = ConcurrentDictionary<string, bool>()
    app.MapGet("/api/places", Func<obj>(fun () -> box {| left = Auth.placesLeft (); of_ = Auth.maxUsers |})) |> ignore
    app.MapPost("/api/register", Func<SignInIn, HttpContext, IResult>(fun body ctx ->
        let key = RateLimits.visitorIp ctx + DateTime.UtcNow.ToString "|yyyy-MM-dd"
        if registered.GetOrAdd(key, 0) >= 3 then Results.Json({| error = "Too many new accounts from here today." |}, statusCode = 429) else
        match Auth.register body.name body.password with
        | Ok (acct, token) ->
            registered.AddOrUpdate(key, 1, fun _ n -> n + 1) |> ignore
            Auth.setCookie ctx token
            Results.Ok {| signed_in = true; label = acct.Label |}
        | Error e -> Results.Json({| error = e |}, statusCode = 400))).RequireRateLimiting("signin") |> ignore
    app.MapPost("/api/signout", Func<HttpContext, IResult>(fun ctx -> Auth.signOut ctx; Results.Ok {| signed_in = false |})) |> ignore
    // The robot to draw (wwwroot/robot.js): your own when signed in, Remy's default otherwise.
    app.MapGet("/api/robot", Func<HttpContext, obj>(fun ctx ->
        match Auth.account ctx with
        | Some a -> box (Robot.forAccount (currentLib ()) a)
        | None -> box (Robot.forShare (currentLib ()) "remy" []))) |> ignore
    // Everyone's robots, for the gallery page; `mine` is the seed of the visitor's own.
    app.MapGet("/api/robots", Func<HttpContext, obj>(fun ctx ->
        let lib = currentLib ()
        let mine = Auth.account ctx |> Option.map (fun a -> (Robot.forAccount lib a).seed)
        box {| robots = Robot.all lib; mine = (match mine with Some s -> box s | None -> null) |})) |> ignore
    // One robot by its seed, for the visit page: anyone may look, only its owner may talk to it.
    app.MapGet("/api/robot/seed/{seed:int}", Func<HttpContext, int, IResult>(fun ctx seed ->
        let lib = currentLib ()
        match Robot.all lib |> List.tryFind (fun r -> r.seed = seed) with
        | Some r ->
            let mine = Auth.account ctx |> Option.exists (fun a -> (Robot.forAccount lib a).seed = seed)
            Results.Ok {| robot = r; mine = mine |}
        | None -> Results.NotFound())) |> ignore
    app.MapGet("/api/robot/share/{id}", Func<string, IResult>(fun id ->
        match Share.get id with
        | Some sh ->
            let tl =
                try Text.Json.JsonSerializer.Deserialize<Render.Segment' list>(sh.Timeline, Text.Json.JsonSerializerOptions(PropertyNameCaseInsensitive = true))
                with _ -> []
            let mood = if String.IsNullOrEmpty sh.Mood then null else (try box (Text.Json.JsonSerializer.Deserialize<Mood.Mood> sh.Mood) with _ -> null)
            Results.Ok {| robot = Robot.forShare (currentLib ()) id tl; timeline = tl; mood = mood |}
        | None -> Results.NotFound())) |> ignore

    app.MapGet("/api/me", Func<HttpContext, obj>(fun ctx ->
        match Auth.account ctx with
        | Some a ->
            let budget = Usage.budgetFor a
            box {| signed_in = true; label = a.Label
                   budget_used = Math.Round(min 1.0 (Usage.spentTodayBy a.Id / max 0.0001 budget), 2) |}
        | None -> box {| signed_in = false |})) |> ignore

    // a person's ear outranks the examiner: thumbs-down takes a pieced-together word out of use
    app.MapPost("/api/forged/{word}/vote", Func<string, VoteIn, HttpContext, IResult>(fun word body ctx ->
        match Auth.account ctx with
        | None -> needSignIn ()
        | Some _ ->
            if Forge.vote rawDir word body.good then reload ()
            Results.Ok {| word = word; good = body.good |})).RequireRateLimiting("say") |> ignore
    app.MapPost("/api/forged/evaluate", Func<HttpContext, IResult>(fun ctx ->
        match Auth.account ctx with
        | None -> needSignIn ()
        | Some _ -> forger.Evaluate(); Results.Accepted())).RequireRateLimiting("signin") |> ignore

    app.MapPost("/api/ask", Func<AskIn, HttpContext, Threading.Tasks.Task<IResult>>(fun body ctx ->
        task {
            match Auth.account ctx with
            | None -> return needSignIn ()
            | Some acct ->
            match Usage.blockReason acct with
            | Some reason -> return Results.Json({| error = reason; budget = true |}, statusCode = 429)
            | None ->
            let body = { body with message = cleanText body.message }
            if String.IsNullOrWhiteSpace body.message then return Results.BadRequest {| error = "empty message" |}
            elif body.message.Length > RateLimits.maxMessageChars then
                return Results.BadRequest {| error = $"Please keep questions under {RateLimits.maxMessageChars} characters." |}
            else
            let sid = if Memory.validSession body.session_id then body.session_id else Guid.NewGuid().ToString("N")
            if sessions.Count > 2000 then sessions.Clear() // memory is in remy.db; this is only a cache
            // a returning visitor's history comes back from remy.db
            let history, gate = sessions.GetOrAdd($"{acct.Id}:{sid}", fun _ -> Memory.toHistory (Memory.recall acct.Id sid), new SemaphoreSlim(1))
            do! gate.WaitAsync()
            Sprite.Background.hold ()
            try
                try
                    let lib = currentLib ()
                    let clock = Diagnostics.Stopwatch.StartNew()
                    let wish ws = (Robot.noteWishes acct.Id ws; learner.Wish ws; forger.Wish ws)
                    let progress = Progress.start acct.Id body.progress_id
                    // besides its tapes, Remy can look things up (World.fs): the web, weather, time, notes about you
                    let onUsage = Usage.record (Some acct.Id) "reply" Agent.model
                    let extras : Agent.Extras =
                        { Tools = World.tools; Run = World.run client lib acct.Id onUsage progress; Context = World.context acct.Id
                          Stopped = (fun () -> ctx.RequestAborted.IsCancellationRequested) }
                    let! reply = Agent.respond ((if lastWasSound.ContainsKey $"{acct.Id}:{sid}" then Agent.systemPromptWords else Agent.systemPrompt) + World.guidance + Robot.temperGuidance (Robot.hash $"account:{acct.Id}")) extras progress client lib wish embedQuery onUsage history body.message
                    if ctx.RequestAborted.IsCancellationRequested then return Results.StatusCode 499 else   // the listener pressed stop
                    Stats.record reply clock.Elapsed.TotalSeconds
                    // never two sound-only replies in a row
                    if reply.Clips.IsEmpty && reply.Sound <> "" then lastWasSound[$"{acct.Id}:{sid}"] <- true else lastWasSound.TryRemove $"{acct.Id}:{sid}" |> ignore
                    if lastWasSound.Count > 5000 then lastWasSound.Clear()
                    let tClaude = clock.Elapsed.TotalSeconds
                    let mutable tMood = 0.0
                    let mutable tRender = 0.0
                    let mutable replyId = null
                    let mutable timeline : Render.Segment' list = []
                    let mutable mood = Mood.neutral
                    if reply.Clips.IsEmpty && reply.Sound <> "" then
                        // an answer in sound alone: a chirp for yes, a wind-down for sad
                        progress "Answering with a sound…"
                        let m = { Mood.neutral with mood = (match reply.Sound with "sad" | "no" -> "shy" | "puzzled" -> "confused" | _ -> "happy"); by = "sound" }
                        mood <- m
                        let moodJson = Text.Json.JsonSerializer.Serialize m
                        let! mp3, tl = Render.sound reply.Sound (Robot.hash body.message)
                        timeline <- tl
                        replyId <- store { Question = Some body.message; Caption = reply.Intended; Clips = clipInfo reply.Clips; Mp3 = mp3; Timeline = tl; Mood = moodJson }
                        Memory.remember acct.Id sid body.message reply.Intended [] moodJson
                    if not reply.Clips.IsEmpty then
                        // TypeSafe AI decides Remy's mood: it shapes the gestures and the robot's face
                        progress "TypeSafe AI is choosing Remy's mood…"
                        // usually well under a second; if TypeSafe is slow, don't keep the listener waiting for a mood
                        let moodTask = Mood.decide body.message reply.Intended
                        let! _ = Threading.Tasks.Task.WhenAny(moodTask, Threading.Tasks.Task.Delay 1500)
                        let m = if moodTask.IsCompletedSuccessfully then moodTask.Result else Mood.neutral
                        tMood <- clock.Elapsed.TotalSeconds - tClaude
                        mood <- m
                        if m.by = "typesafe" then progress $"Feeling {m.mood}"
                        progress "Splicing the clips with robot sounds…"
                        let moodJson = Text.Json.JsonSerializer.Serialize m
                        let! mp3, tl = Render.render rawDir reply.Clips (Some (m.warm, m.digital))
                        timeline <- tl
                        tRender <- clock.Elapsed.TotalSeconds - tClaude - tMood
                        replyId <- store { Question = Some body.message; Caption = reply.Intended; Clips = clipInfo reply.Clips; Mp3 = mp3; Timeline = tl; Mood = moodJson }
                        Memory.remember acct.Id sid body.message reply.Intended (reply.Clips |> List.map _.Id) moodJson
                    return Results.Ok
                        {| session_id = sid
                           intended = reply.Intended
                           facts = reply.Facts
                           note = Option.toObj reply.Note
                           reply_id = replyId
                           timeline = timeline
                           mood = mood
                           seconds = {| claude = Math.Round(tClaude, 1); mood = Math.Round(tMood, 1); splice = Math.Round(tRender, 1); total = Math.Round(clock.Elapsed.TotalSeconds, 1) |}
                           audio = (if isNull replyId then null else $"/api/audio/{replyId}")
                           clips = reply.Clips |> List.map (fun c -> {| id = c.Id; text = c.Text; source = c.Source.Title |}) |}
                with
                | :? Anthropic.Exceptions.AnthropicRateLimitException ->
                    return Results.Json({| error = "Rate limited by the Claude API; try again shortly." |}, statusCode = 429)
                | :? Anthropic.Exceptions.AnthropicApiException as e ->
                    eprintfn $"Claude API error: {e.Message}"
                    return Results.Json({| error = "Claude API error." |}, statusCode = 502)
            finally
                Progress.finish body.progress_id
                Sprite.Background.release ()
                gate.Release() |> ignore
        })).RequireRateLimiting("ask") |> ignore

    app.MapGet("/api/progress/{id}", Func<string, int, HttpContext, IResult>(fun id since ctx ->
        match Auth.account ctx with
        | None -> needSignIn ()
        | Some acct ->
            match Progress.read acct.Id id since with
            | Some (lines, isDone) -> Results.Ok {| lines = lines; ``done`` = isDone |}
            | None -> Results.NotFound())) |> ignore

    // "Repeat after me": splice the given text directly, no Claude involved.
    app.MapPost("/api/say", Func<AskIn, Threading.Tasks.Task<IResult>>(fun body ->
        task {
            let text = if isNull body.message then "" else body.message
            if text.Length > RateLimits.maxMessageChars then
                return Results.BadRequest {| error = $"Please keep it under {RateLimits.maxMessageChars} characters."; missing = List.empty<string> |} else
            let parts = currentLib().Cover text
            let clips = parts |> List.choose (function Choice1Of2 c -> Some c | _ -> None)
            let missing = parts |> List.choose (function Choice2Of2 w -> Some w | _ -> None)
            if clips.IsEmpty then return Results.BadRequest {| error = "none of those words are in the library"; missing = missing |} else
            let! mp3, timeline = Render.render rawDir clips None
            let replyId = store { Question = None; Caption = (clips |> List.map _.Text |> String.concat " "); Clips = clipInfo clips; Mp3 = mp3; Timeline = timeline; Mood = "" }
            return Results.Ok
                {| audio = $"/api/audio/{replyId}"; reply_id = replyId; missing = missing; timeline = timeline
                   clips = clips |> List.map (fun c -> {| id = c.Id; text = c.Text; source = c.Source.Title |}) |}
        })).RequireRateLimiting("say") |> ignore

    app.MapGet("/api/audio/{id}", Func<string, IResult>(fun id ->
        match recent.TryGetValue id with
        | true, r -> Results.File(r.Mp3, "audio/mpeg")
        | _ -> Results.NotFound())) |> ignore

    // The radio dial (radio.html): every recording is a station, spread across
    // 88.1-103.9 MHz on odd decimals. Remy FM's own: your last reply at 104.9,
    // The Volta & Moth Hour at 106.3 and the news at 107.9 (Radio.fs).
    let stations () =
        let srcs = currentLib().Recordings |> Array.sortBy _.Id
        let n = max 1 srcs.Length
        // short names ("A Christmas Carol"); keep the chapter where several stations would share one
        let brief (t: string) = (t.Split([| ','; ':'; '(' |], 2)[0]).Trim()
        let longer (t: string) = (t.Split('(')[0]).Trim().TrimEnd(',', ':')
        let clash = srcs |> Array.countBy (fun s -> brief s.Title) |> Array.filter (fun (_, c) -> c > 1) |> Array.map fst |> set
        srcs |> Array.mapi (fun i s ->
            let raw = 88.1 + (float i + 0.5) * (103.9 - 88.1) / float n
            let freq = Math.Round((Math.Round((raw - 0.1) / 0.2) * 0.2 + 0.1), 1)
            let short = if clash.Contains(brief s.Title) then longer s.Title else brief s.Title
            {| id = s.Id; freq = freq; name = short; title = s.Title
               seconds = (if s.Words.Length = 0 then 0.0 else Math.Round(s.Words[s.Words.Length - 1].End, 1)) |})
    app.MapGet("/api/stations", Func<obj>(fun () ->
        box {| stations = stations ()
               remy = [ {| id = "__news"; freq = 107.9; name = "Remy FM News"; title = "Today's headlines, read in old recordings" |}
                        {| id = "__show"; freq = 106.3; name = "The Volta & Moth Hour"; title = "Two robots argue; call in to join them" |}
                        {| id = "__remy"; freq = 104.9; name = "Remy FM"; title = "Remy's last reply to you" |} ] |})) |> ignore

    // ---- Remy FM's programmes (Radio.fs) ----
    let broadcastJson (kind: string) =
        let making = radio.Refresh kind
        match radio.Latest kind with
        | Some b ->
            box {| id = b.Id; kind = kind; title = b.Title; made_at = b.MadeAt; lines = b.Lines; timeline = b.Timeline
                   audio = $"/api/broadcast/audio/{b.Id}"; making = making |}
        | None -> box {| id = null; kind = kind; making = making |}
    app.MapGet("/api/broadcast/{kind}", Func<string, IResult>(fun kind ->
        if kind = "news" || kind = "show" then Results.Ok(broadcastJson kind) else Results.NotFound())) |> ignore
    app.MapGet("/api/broadcast/audio/{id}", Func<string, IResult>(fun id ->
        match radio.Find id with
        | Some b -> Results.File(b.Mp3, "audio/mpeg", enableRangeProcessing = true)
        | None -> Results.NotFound())) |> ignore
    // The show's hosts, with their robots (gears from their own recordings).
    app.MapGet("/api/radio/hosts", Func<obj>(fun () ->
        let lib = currentLib ()
        Radio.hosts |> List.map (fun h ->
            {| key = h.Key; name = h.Name; blurb = h.Blurb; robot = Robot.forShare (Radio.voiceOf lib h) h.Key [] |}) |> box)) |> ignore
    app.MapPost("/api/show/call", Func<CallIn, HttpContext, Threading.Tasks.Task<IResult>>(fun body ctx ->
        task {
            match Auth.account ctx with
            | None -> return needSignIn ()
            | Some acct ->
            match Usage.blockReason acct with
            | Some reason -> return Results.Json({| error = reason; budget = true |}, statusCode = 429)
            | None ->
            let message = cleanText body.message
            if message = "" then return Results.BadRequest {| error = "Say something to the hosts first." |}
            elif message.Length > RateLimits.maxMessageChars then
                return Results.BadRequest {| error = $"Please keep it under {RateLimits.maxMessageChars} characters." |}
            else
            let progress = Progress.start acct.Id body.progress_id
            try
                try
                    match! radio.CallIn(acct.Id, message, progress) with
                    | None -> return Results.Json({| error = "The line crackled and dropped. Try calling again." |}, statusCode = 502)
                    | Some c ->
                        let id = store { Question = Some message; Caption = (c.Lines |> List.map (fun l -> $"{l.name}: {l.caption}") |> String.concat " "); Clips = []; Mp3 = c.Mp3; Timeline = c.Timeline; Mood = "" }
                        return Results.Ok {| lines = c.Lines; timeline = c.Timeline; audio = $"/api/audio/{id}"
                                             screened = Option.toObj c.Screened; lead = Option.toObj c.Lead |}
                with
                | :? Anthropic.Exceptions.AnthropicRateLimitException ->
                    return Results.Json({| error = "Rate limited by the Claude API; try again shortly." |}, statusCode = 429)
                | :? Anthropic.Exceptions.AnthropicApiException as e ->
                    eprintfn $"Claude API error: {e.Message}"
                    return Results.Json({| error = "Claude API error." |}, statusCode = 502)
            finally
                Progress.finish body.progress_id
        })).RequireRateLimiting("ask") |> ignore
    app.MapGet("/api/station/{id}", Func<string, IResult>(fun id ->
        match currentLib().Recordings |> Array.tryFind (fun s -> s.Id = id) with
        | Some s -> Results.File(path = Path.Combine(rawDir, s.Id + ".mp3"), contentType = "audio/mpeg", enableRangeProcessing = true)
        | None -> Results.NotFound())) |> ignore
    // Remy FM's default programme (before a visitor has asked anything): a spliced greeting
    let mutable greeting : (int * byte[]) option = None   // (library size it was made with, mp3)
    app.MapGet("/api/radio/remy", Func<Threading.Tasks.Task<IResult>>(fun () ->
        task {
            let lib = currentLib ()
            match greeting with
            | Some (n, mp3) when n = lib.WordCount -> return Results.File(mp3, "audio/mpeg")
            | _ ->
                let clips =
                    lib.Cover "hello my friends this is the radio and I am here with you"
                    |> List.choose (function Choice1Of2 c -> Some c | _ -> None)
                if clips.IsEmpty then return Results.NotFound() else
                let! mp3, _ = Render.render rawDir clips None
                greeting <- Some (lib.WordCount, mp3)
                return Results.File(mp3, "audio/mpeg")
        })) |> ignore
    // MediaPipe hand model, downloaded once to data/models by the Sprite build
    app.MapGet("/models/hand_landmarker.task", Func<IResult>(fun () ->
        let f = Path.Combine(dataDir, "models", "hand_landmarker.task")
        if File.Exists f then Results.File(f, "application/octet-stream") else Results.NotFound())) |> ignore

    // Voice input: forward a recording to the local Whisper service (corpus/stt_server.py).
    let sttUrl = env "REMY_STT_URL" "http://127.0.0.1:8081"
    let stt = new Net.Http.HttpClient(Timeout = TimeSpan.FromSeconds 60.0)
    app.MapPost("/api/transcribe", Func<HttpRequest, Threading.Tasks.Task<IResult>>(fun req ->
        task {
            if (Auth.account req.HttpContext).IsNone then return needSignIn ()
            elif req.ContentLength.HasValue && req.ContentLength.Value > 2_000_000L then
                return Results.Json({| error = "That recording is too long." |}, statusCode = 413) else
            use ms = new MemoryStream()
            do! req.Body.CopyToAsync ms
            if ms.Length = 0L || ms.Length > 2_000_000L then
                return Results.BadRequest {| error = "No recording received." |} else
            try
                use content = new Net.Http.ByteArrayContent(ms.ToArray())
                use! r = stt.PostAsync(sttUrl + "/transcribe", content)
                let! body = r.Content.ReadAsStringAsync()
                return Results.Content(body, "application/json", Text.Encoding.UTF8, int r.StatusCode)
            with e ->
                eprintfn $"stt: {e.Message}"
                return Results.Json({| error = "Remy's ears aren't working right now." |}, statusCode = 503)
        })).RequireRateLimiting("say") |> ignore

    // Memory: a returning visitor's past exchanges, replayable; and "Forget me".
    let parseMood (json: string) =
        if String.IsNullOrEmpty json then None
        else try Some(Text.Json.JsonSerializer.Deserialize<Mood.Mood> json) with _ -> None
    let moodBias (json: string) = parseMood json |> Option.map (fun m -> m.warm, m.digital)
    let pastTurn (sid: string) (t: Memory.Turn) =
        let clips = t.ClipIds |> List.choose (currentLib().TryClip)
        {| turn = t.Turn; question = t.Question; intended = t.Caption
           clips = clips |> List.map (fun c -> {| id = c.Id; text = c.Text; source = c.Source.Title |})
           audio = $"/api/history/{sid}/{t.Turn}/audio"
           mood = (match parseMood t.Mood with Some m -> box m | None -> null) |}
    app.MapGet("/api/history/{sid}", Func<string, HttpContext, IResult>(fun sid ctx ->
        match Auth.account ctx with
        | None -> needSignIn ()
        | Some _ when not (Memory.validSession sid) -> Results.BadRequest()
        | Some acct -> Results.Ok(Memory.recall acct.Id sid |> List.map (pastTurn sid)))) |> ignore
    app.MapGet("/api/history/{sid}/{turn:int}/audio", Func<string, int, HttpContext, Threading.Tasks.Task<IResult>>(fun sid turn ctx ->
        task {
            match Auth.account ctx with
            | None -> return needSignIn ()
            | Some _ when not (Memory.validSession sid) -> return Results.BadRequest()
            | Some acct ->
            match Memory.recall acct.Id sid |> List.tryFind (fun t -> t.Turn = turn) with
            | None -> return Results.NotFound()
            | Some t ->
                match t.ClipIds |> List.choose (currentLib().TryClip) with
                | [] -> return Results.NotFound()
                | clips ->
                    let! mp3, _ = Render.render rawDir clips (moodBias t.Mood)
                    return Results.File(mp3, "audio/mpeg")
        })).RequireRateLimiting("say") |> ignore
    app.MapDelete("/api/history/{sid}", Func<string, HttpContext, IResult>(fun sid ctx ->
        match Auth.account ctx with
        | None -> needSignIn ()
        | Some _ when not (Memory.validSession sid) -> Results.BadRequest()
        | Some acct ->
            Memory.forget acct.Id sid
            World.forgetNotes acct.Id          // and the notes Remy kept about you
            sessions.TryRemove $"{acct.Id}:{sid}" |> ignore
            Results.NoContent())) |> ignore

    // Sharing: save a recent reply and get a link, /r/<id>.
    app.MapPost("/api/share", Func<ShareIn, IResult>(fun body ->
        match recent.TryGetValue(if isNull body.reply_id then "" else body.reply_id) with
        | true, r ->
            let q = if body.include_question then r.Question else None
            let id = Share.create q r.Caption r.Clips r.Mp3 r.Timeline r.Mood (Share.cardOf body.image)
            Results.Ok {| url = $"/r/{id}" |}
        | _ -> Results.NotFound {| error = "That reply has expired; ask Remy again to share a fresh one." |})).RequireRateLimiting("say") |> ignore

    app.MapGet("/r/{id}", Func<string, HttpContext, IResult>(fun id ctx ->
        match Share.get id with
        | Some s ->
            // link previews need an absolute address; the proxy in front of the Sprite speaks https
            let host = ctx.Request.Host.Value
            let scheme = if host.StartsWith "localhost" || host.StartsWith "127.0.0.1" then "http" else "https"
            Results.Content(Share.page $"{scheme}://{host}" s, "text/html; charset=utf-8")
        | None -> Results.NotFound())) |> ignore
    app.MapGet("/api/share/{id}/image", Func<string, HttpContext, IResult>(fun id ctx ->
        match Share.image id with
        | Some bytes ->
            ctx.Response.Headers.CacheControl <- "public, max-age=86400"
            Results.File(bytes, "image/jpeg")
        | None -> Results.NotFound())) |> ignore

    app.MapGet("/api/share/{id}/audio", Func<string, IResult>(fun id ->
        match Share.get id with
        | Some s -> Results.File(s.Audio, "audio/mpeg")
        | None -> Results.NotFound())) |> ignore

    app.Run()
    0
