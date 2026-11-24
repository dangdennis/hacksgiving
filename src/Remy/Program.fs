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
    let rawDir, wordsDir = Path.Combine(dataDir, "raw"), Path.Combine(dataDir, "words")
    let lib = Corpus.load rawDir wordsDir
    printfn $"Loaded {lib.Sources.Length} recordings, {lib.WordCount} words, {lib.VocabularySize} distinct."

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

    let builder = WebApplication.CreateBuilder(args)
    let app = builder.Build()
    app.UseDefaultFiles().UseStaticFiles() |> ignore

    app.MapGet("/healthz", Func<obj>(fun () -> {| ok = true; recordings = lib.Sources.Length; words = lib.WordCount |})) |> ignore

    app.MapGet("/api/sources", Func<obj>(fun () ->
        lib.Sources |> Array.map (fun s -> {| id = s.Id; title = s.Title; license = s.License; words = s.Words.Length |}) |> box)) |> ignore

    app.MapPost("/api/ask", Func<AskIn, Threading.Tasks.Task<IResult>>(fun body ->
        task {
            if String.IsNullOrWhiteSpace body.message then return Results.BadRequest {| error = "empty message" |} else
            let sid = if String.IsNullOrWhiteSpace body.session_id then Guid.NewGuid().ToString("N") else body.session_id
            let history, gate = sessions.GetOrAdd(sid, fun _ -> Collections.Generic.List(), new SemaphoreSlim(1))
            do! gate.WaitAsync()
            try
                try
                    let! reply = Agent.respond client lib history body.message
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
        })) |> ignore

    // "Repeat after me": splice the given text directly, no Claude involved.
    app.MapPost("/api/say", Func<AskIn, Threading.Tasks.Task<IResult>>(fun body ->
        task {
            let parts = lib.Cover(if isNull body.message then "" else body.message)
            let clips = parts |> List.choose (function Choice1Of2 c -> Some c | _ -> None)
            let missing = parts |> List.choose (function Choice2Of2 w -> Some w | _ -> None)
            if clips.IsEmpty then return Results.BadRequest {| error = "none of those words are in the library"; missing = missing |} else
            let! mp3 = Render.render rawDir clips
            return Results.Ok
                {| audio = store mp3; missing = missing
                   clips = clips |> List.map (fun c -> {| id = c.Id; text = c.Text; source = c.Source.Title |}) |}
        })) |> ignore

    app.MapGet("/api/audio/{id}", Func<string, IResult>(fun id ->
        match audio.TryGetValue id with
        | true, mp3 -> Results.File(mp3, "audio/mpeg")
        | _ -> Results.NotFound())) |> ignore

    app.Run()
    0
