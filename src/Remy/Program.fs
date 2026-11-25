module Remy.Program

open System
open System.Collections.Concurrent
open System.IO
open System.Threading
open Microsoft.AspNetCore.Builder
open Microsoft.AspNetCore.Http
open Anthropic
open Anthropic.Models.Beta.Messages

[<CLIMutable>]
type AskIn = { message: string; session_id: string }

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
        printfn $"Reloaded library: {fresh.Sources.Length} recordings, {fresh.VocabularySize} distinct words."
    printfn $"Loaded {currentLib().Sources.Length} recordings, {currentLib().WordCount} words, {currentLib().VocabularySize} distinct."

    // On a Sprite, REMY_ANTHROPIC_BASE_URL points at the Sprites connector gateway,
    // which adds the API key itself; locally, ANTHROPIC_API_KEY is used.
    let client =
        match Environment.GetEnvironmentVariable "REMY_ANTHROPIC_BASE_URL" with
        | null | "" -> new AnthropicClient()
        | url -> new AnthropicClient(BaseUrl = url, ApiKey = "via-sprites-connector")

    let sessions = ConcurrentDictionary<string, Collections.Generic.List<BetaMessageParam> * SemaphoreSlim>()
    let audio = ConcurrentDictionary<string, byte[]>()
    let store (mp3: byte[]) =
        // Keep memory bounded: drop older replies once the cache is full.
        if audio.Count > 300 then
            for k in Seq.truncate 100 audio.Keys |> Array.ofSeq do audio.TryRemove k |> ignore
        let id = Guid.NewGuid().ToString("N")
        audio[id] <- mp3
        $"/api/audio/{id}"

    let learner = Learner.Learner(client, currentLib, reload, Learner.Wishlist())

    let builder = WebApplication.CreateBuilder(args)
    RateLimits.add builder.Services
    let app = builder.Build()
    app.UseDefaultFiles().UseStaticFiles() |> ignore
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

    if env "REMY_LEARN" "on" <> "off" then
        learner.Run(app.Lifetime.ApplicationStopping) |> ignore

    app.MapGet("/healthz", Func<obj>(fun () -> {| ok = true; recordings = currentLib().Sources.Length; words = currentLib().WordCount |})) |> ignore
    app.MapGet("/api/stats", Func<obj>(fun () -> box (Stats.compute (currentLib ()) (box (learner.ProactiveState()))))) |> ignore
    app.MapGet("/api/learning", Func<obj>(fun () -> box (learner.Status()))) |> ignore

    app.MapGet("/api/sources", Func<obj>(fun () ->
        currentLib().Sources |> Array.map (fun s -> {| id = s.Id; title = s.Title; license = s.License; words = s.Words.Length |}) |> box)) |> ignore

    app.MapPost("/api/ask", Func<AskIn, Threading.Tasks.Task<IResult>>(fun body ->
        task {
            if String.IsNullOrWhiteSpace body.message then return Results.BadRequest {| error = "empty message" |}
            elif body.message.Length > RateLimits.maxMessageChars then
                return Results.BadRequest {| error = $"Please keep questions under {RateLimits.maxMessageChars} characters." |}
            else
            let sid = if String.IsNullOrWhiteSpace body.session_id then Guid.NewGuid().ToString("N") else body.session_id
            let history, gate = sessions.GetOrAdd(sid, fun _ -> Collections.Generic.List(), new SemaphoreSlim(1))
            do! gate.WaitAsync()
            try
                try
                    let lib = currentLib ()
                    let clock = Diagnostics.Stopwatch.StartNew()
                    let! reply = Agent.respond client lib learner.Wish history body.message
                    Stats.record reply clock.Elapsed.TotalSeconds
                    let mutable audioUrl = null
                    if not reply.Clips.IsEmpty then
                        let! mp3 = Render.render rawDir reply.Clips
                        audioUrl <- store mp3
                    return Results.Ok
                        {| session_id = sid
                           intended = reply.Intended
                           note = Option.toObj reply.Note
                           audio = audioUrl
                           clips = reply.Clips |> List.map (fun c -> {| id = c.Id; text = c.Text; source = c.Source.Title |}) |}
                with
                | :? Anthropic.Exceptions.AnthropicRateLimitException ->
                    return Results.Json({| error = "Rate limited by the Claude API; try again shortly." |}, statusCode = 429)
                | :? Anthropic.Exceptions.AnthropicApiException as e ->
                    eprintfn $"Claude API error: {e.Message}"
                    return Results.Json({| error = "Claude API error." |}, statusCode = 502)
            finally
                gate.Release() |> ignore
        })).RequireRateLimiting("ask") |> ignore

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
            let! mp3 = Render.render rawDir clips
            return Results.Ok
                {| audio = store mp3; missing = missing
                   clips = clips |> List.map (fun c -> {| id = c.Id; text = c.Text; source = c.Source.Title |}) |}
        })).RequireRateLimiting("say") |> ignore

    app.MapGet("/api/audio/{id}", Func<string, IResult>(fun id ->
        match audio.TryGetValue id with
        | true, mp3 -> Results.File(mp3, "audio/mpeg")
        | _ -> Results.NotFound())) |> ignore

    app.Run()
    0
