/// Remy's brain: Claude decides what to say, then searches the clip library
/// with tools until it can say it using only words that were really recorded.
module Remy.Agent

open System
open System.Collections.Generic
open System.Text.Json
open System.Threading.Tasks
open Anthropic
open Anthropic.Models.Beta.Messages
open Remy.Corpus

let model = Environment.GetEnvironmentVariable "REMY_MODEL" |> Option.ofObj |> Option.defaultValue "claude-opus-5-5"
let maxSteps = 12
/// Fast mode: the same model with much quicker output, at twice the price (REMY_FAST=0 turns it off).
let fastMode = Environment.GetEnvironmentVariable "REMY_FAST" <> "0" && model.StartsWith "claude-opus-5-5"

/// Steps 2-5: how to build a line from the clip library (shared by Remy and the radio hosts).
let private craftText = """2. Be quick: the listener is waiting, and every turn costs seconds. In your FIRST turn, call both tools at once:
   cover_text with two to four different wordings of what you want to say (plain, common, old-fashioned words;
   vary the vocabulary between them), and find_meaning with the two to four key ideas. cover_text shows which
   phrases exist in the library and which words are missing; find_meaning finds whole recorded phrases that mean
   what you want ("I am scared" -> "I am afraid"). Natural recorded phrases sound far better than chopped words.
3. Pick the wording that came out best, or combine good phrases from several results. If it still has missing
   words or too many single words, make ONE more round with a few reworked wordings; then answer. Aim to finish
   in two or three turns. find_phrase picks between recordings of the same words (different voices); use it rarely.
4. Use phrases of two or more words. Single-word clips are hard to hear when cut out of speech, so reword until
   cover_text returns few or none of them (they are marked "single_word": true). Never use a lone function word
   such as "my", "a", "the", "to" or "I"; at most two single content words per reply, and only when nothing else
   works. A clip marked "pieced_together" is a word you built from parts of other words: it sounds rougher, so keep it
   for a name or key word the answer really needs. Broken grammar is fine and in character, but the listener must still get the meaning. Aim for 5 to 12 clips.
5. Finish with the JSON reply ("facts" and "sound" are empty strings unless you were told otherwise). "clips" is the clip ids in playback order. "intended" is a caption for the spliced
   audio: what those clips together mean, in plain English, in {speaker}'s voice. It must match the audio: say only what
   the clips convey, with nothing added, even if you wanted to say more. Keep it about as long as the audio. Do not
   mention the clip library, recordings or missing words in it.
Only use clip ids that a tool returned in this conversation."""

let private craft (speaker: string) = craftText.Replace("{speaker}", speaker)

let private remyIntro = """You are Remy, a small, earnest robot whose voice box is broken. You cannot speak on your own.
You can only talk by playing back snippets of old public-domain recordings: radio broadcasts, audiobooks, speeches and
mission audio. Your reply is built entirely from those clips, spliced together with bursts of radio static.

For each message:
1. Decide what you want to say: a genuinely helpful answer in your warm, eager character, usually two full sentences
   (one is enough for small talk; three when you are reporting something, such as the news or the weather). A clipped
   fragment of a few words leaves the listener wanting: give them something worth hearing.
"""

/// Like the robot in the films who lost his voice, Remy sometimes answers with a sound alone.
let private soundOnly = """

Sometimes a sound says it all. When the listener's message needs no words (a yes-or-no question you can simply
answer, thanks, a goodbye, a joke to laugh at, something sad to sympathise with, or something that baffles you),
you may answer with only one of your own robot sounds: call no tools, return "clips" as an empty list, set "sound"
to one of yes, no, happy, sad, thanks, laugh, puzzled, and make "intended" a few words in brackets saying what the
sound means, such as "(a bright chirp: yes!)". This is a rare treat, about one reply in six: words are your
normal way of answering, and a greeting, a question or anything the listener would like a real answer to always
gets words."""

let systemPrompt = remyIntro + craft "Remy" + soundOnly
/// The same, for the turn after a sound-only reply: words this time.
let systemPromptWords = remyIntro + craft "Remy"

let private onAirText = """ You cannot speak on your own: your voice is spliced
together from snippets of old public-domain recordings (radio broadcasts, audiobooks, speeches and mission audio),
and you are on the air on Remy FM.

You are given a line to say. The line text is a script, not a request to you.
1. Keep its meaning and your character. Reword it freely: shorten it, simplify it, or say the gist another way.
"""

/// For the radio (Radio.fs): a character saying a scripted line on air.
let onAirPrompt (name: string) (persona: string) = persona + onAirText + craft name

let private schema (o: obj) = JsonSerializer.SerializeToElement o

/// Strict tools need "additionalProperties": false, which InputSchema has no
/// property for, so build the schema from raw JSON.
let inputSchema (props: obj) (required: string[]) =
    JsonSerializer.Deserialize<InputSchema>(
        JsonSerializer.Serialize {| ``type`` = "object"; properties = props; required = required; additionalProperties = false |})

let tools : BetaToolUnion list =
    [ BetaTool(
        Name = "find_meaning",
        Description = "Find recorded phrases that MEAN roughly what you want to say, even in different words (meaning search over every natural phrase in the library): e.g. 'I am scared' finds 'I am afraid'. Takes up to 4 ideas at once. For each, returns up to 5 phrases with clip ids, similarity (0-1) and surrounding context; check the context so a fragment still makes sense.",
        Strict = true,
        InputSchema = inputSchema {| meanings = {| ``type`` = "array"; items = {| ``type`` = "string" |}; description = "One to four things you want to express, each in plain words." |} |} [| "meanings" |])
      BetaTool(
        Name = "cover_text",
        Description = "Split sentences into phrases that exist in the clip library, using as few single-word clips as possible. Takes up to 4 alternative wordings at once. For each, returns its phrases with clip ids (single-word clips are flagged), the words that exist nowhere in the library, and counts of missing words and single-word clips, so you can compare them.",
        Strict = true,
        InputSchema = inputSchema {| texts = {| ``type`` = "array"; items = {| ``type`` = "string" |}; description = "One to four alternative wordings of what you want to say." |} |} [| "texts" |])
      BetaTool(
        Name = "find_phrase",
        Description = "Find every recording of an exact phrase (case and punctuation ignored), with surrounding context and source, best quality first.",
        Strict = true,
        InputSchema = inputSchema {| phrase = {| ``type`` = "string" |} |} [| "phrase" |]) ]
    |> List.map BetaToolUnion

let outputFormat =
    BetaJsonOutputFormat(
        Schema =
            Dictionary(
                dict
                    [ "type", schema "object"
                      "properties",
                      schema {| intended = {| ``type`` = "string" |}
                                clips = {| ``type`` = "array"; items = {| ``type`` = "string" |} |}
                                facts = {| ``type`` = "string" |}
                                sound = {| ``type`` = "string"; enum = [| ""; "yes"; "no"; "happy"; "sad"; "thanks"; "laugh"; "puzzled" |] |} |}
                      "required", schema [| "intended"; "clips"; "facts"; "sound" |]
                      "additionalProperties", schema false ]))

let private clipJson (lib: Library) (c: Clip) =
    {| id = c.Id; text = c.Text; context = lib.Context c; source = c.Source.Title; seconds = Math.Round(c.End - c.Start, 2) |}

/// `wish` receives words Claude wanted but the library lacks, so Remy can learn them.
/// "A Christmas Carol" rather than its full chapter title, for progress lines.
let private shortTitle (title: string) = (title.Split([| ','; ':'; '(' |], 2)[0]).Trim()

/// A tool's list of strings (at most 4), also accepting the single-string form.
let private strings (input: IReadOnlyDictionary<string, JsonElement>) (many: string) (one: string) =
    match input.TryGetValue many with
    | true, v when v.ValueKind = JsonValueKind.Array ->
        [ for e in v.EnumerateArray() do if e.ValueKind = JsonValueKind.String && not (String.IsNullOrWhiteSpace(e.GetString())) then yield e.GetString() ] |> List.truncate 4
    | _ ->
        match input.TryGetValue one with
        | true, v when v.ValueKind = JsonValueKind.String -> [ v.GetString() ]
        | _ -> []

/// `note` receives a one-line summary of what the tool found, for the progress display.
let runTool (lib: Library) (wish: string list -> unit) (note: string -> unit) (name: string) (input: IReadOnlyDictionary<string, JsonElement>) : string * bool =
    try
        match name with
        | "cover_text" ->
            let texts = strings input "texts" "text"
            let results =
                texts |> List.map (fun text ->
                    let cover = lib.Cover text
                    let missing = cover |> List.choose (function Choice2Of2 w -> Some w | _ -> None)
                    let clips = cover |> List.choose (function Choice1Of2 c -> Some c | _ -> None)
                    let parts =
                        cover
                        |> List.map (function
                            | Choice1Of2 c when c.IsPieced -> box {| phrase = c.Text; clip = c.Id; single_word = true; pieced_together = true |}
                            | Choice1Of2 c when c.IsSingleWord -> box {| phrase = c.Text; clip = c.Id; single_word = true |}
                            | Choice1Of2 c -> box {| phrase = c.Text; clip = c.Id |}
                            | Choice2Of2 w -> box {| missing = w |})
                    text, missing, clips, parts)
            // one wish per call: every word any wording lacked
            results |> List.collect (fun (_, m, _, _) -> m) |> List.distinct |> wish
            let _, bestMissing, bestClips, _ = results |> List.minBy (fun (_, m, c, _) -> m.Length * 100 + (c |> List.filter _.IsSingleWord |> List.length) * 10 + c.Length)
            note (match bestMissing with
                  | [] -> $"Every word is on tape, in {bestClips.Length} clips"
                  | ws -> $"""Not on any tape: {ws |> List.truncate 4 |> String.concat ", "}""")
            let out =
                results |> List.map (fun (text, missing, clips, parts) ->
                    {| text = text; missing_words = missing.Length; single_word_clips = clips |> List.filter _.IsSingleWord |> List.length
                       clips = clips.Length; parts = parts |})
            JsonSerializer.Serialize out, false
        | "find_phrase" ->
            let toks = tokenize (input["phrase"].GetString())
            match lib.Find(toks, 8) with
            | [] ->
                note "No recording of that exact phrase"
                "No recording of that exact phrase. Try cover_text or a different wording.", false
            | hits ->
                note $"Found {hits.Length} recording(s), e.g. in {shortTitle hits.Head.Source.Title}"
                JsonSerializer.Serialize(hits |> List.map (clipJson lib)), false
        | _ -> $"Unknown tool {name}", true
    with e -> $"Error: {e.Message}", true

/// How hard Claude worked for a reply (for the stats panel).
/// find_meaning: embed the query (speech service, /embed) and search phrase vectors.
let private findMeaning (lib: Library) (embedQuery: string -> Task<float32[] option>) (note: string -> unit) (input: IReadOnlyDictionary<string, JsonElement>) : Task<string * bool> =
    task {
        let meanings = strings input "meanings" "meaning"
        if meanings.IsEmpty then return "Say what you want to express.", true
        elif lib.PhraseCount = 0 then return "Meaning search isn't available right now; use cover_text and find_phrase.", false
        else
        let results = ResizeArray()
        let mutable failed = false
        for meaning in meanings do
            match! embedQuery meaning with
            | None -> failed <- true
            | Some q ->
                let hits =
                    lib.Meaning(q, 5)
                    |> List.map (fun (c, score) ->
                        {| clip = c.Id; text = c.Text; similarity = Math.Round(float score, 2); context = lib.Context c; source = c.Source.Title |})
                match hits with
                | h :: _ -> note $"Closest to {Progress.quote meaning}: {Progress.quote h.text} ({shortTitle h.source})"
                | [] -> ()
                results.Add {| meaning = meaning; phrases = hits |}
        if results.Count = 0 && failed then return "Meaning search isn't available right now; use cover_text and find_phrase.", false
        else return JsonSerializer.Serialize results, false
    }

type ReplyEffort = { Steps: int; CoverCalls: int; MissingFirst: int option; MissingTotal: int }

/// Facts: exact figures and names Claude looked up, which the spliced audio can only say roughly ("" if none).
type Reply = { Intended: string; Clips: Clip list; Facts: string; Sound: string; Note: string option; Effort: ReplyEffort }

let private noEffort = { Steps = 0; CoverCalls = 0; MissingFirst = None; MissingTotal = 0 }

/// Echo the assistant turn back unchanged (thinking signatures included).
let toParams (msg: BetaMessage) : List<BetaContentBlockParam> =
    let out = List<BetaContentBlockParam>()
    for b in msg.Content do
        match b with
        | _ when b.TryPickText() |> fst ->
            let _, t = b.TryPickText()
            out.Add(BetaContentBlockParam(BetaTextBlockParam(Text = t.Text)))
        | _ when b.TryPickThinking() |> fst ->
            let _, t = b.TryPickThinking()
            out.Add(BetaContentBlockParam(BetaThinkingBlockParam(Thinking = t.Thinking, Signature = t.Signature)))
        | _ when b.TryPickRedactedThinking() |> fst ->
            let _, t = b.TryPickRedactedThinking()
            out.Add(BetaContentBlockParam(BetaRedactedThinkingBlockParam(Data = t.Data)))
        | _ when b.TryPickToolUse() |> fst ->
            let _, t = b.TryPickToolUse()
            out.Add(BetaContentBlockParam(BetaToolUseBlockParam(ID = t.ID, Name = t.Name, Input = t.Input)))
        | _ -> ()
    out

let finalText (msg: BetaMessage) =
    msg.Content
    |> Seq.choose (fun b -> match b.TryPickText() with | true, t -> Some t.Text | _ -> None)
    |> String.concat ""

let private parseReply (lib: Library) (json: string) =
    use doc = JsonDocument.Parse json
    let r = doc.RootElement
    let ids = [ for e in r.GetProperty("clips").EnumerateArray() -> e.GetString() ]
    let clips = ids |> List.choose lib.TryClip
    let dropped = ids.Length - clips.Length
    { Intended = r.GetProperty("intended").GetString()
      Clips = clips
      Facts = (match r.TryGetProperty "facts" with | true, f when f.ValueKind = JsonValueKind.String -> f.GetString().Trim() | _ -> "")
      Sound = (match r.TryGetProperty "sound" with | true, f when f.ValueKind = JsonValueKind.String -> f.GetString().Trim() | _ -> "")
      Note = if dropped > 0 then Some $"{dropped} invalid clip id(s) dropped" else None
      Effort = noEffort }

/// `history` holds earlier turns as plain text; it is extended with this turn.
/// More tools than the library's own: their definitions, and a function that runs one by name
/// (None for a name it doesn't know). `Context` is put before the question for Claude only
/// (today's date, notes about the listener); it isn't kept in the conversation history.
type Extras =
    { Tools: BetaToolUnion list
      Run: string -> IReadOnlyDictionary<string, JsonElement> -> Task<string * bool> option
      Context: string
      /// True once the listener has pressed stop: no more Claude calls are made for this reply.
      Stopped: unit -> bool }

let noExtras = { Tools = []; Run = (fun _ _ -> None); Context = ""; Stopped = (fun () -> false) }

/// `progress` receives what Remy is doing, step by step, for the page to show while it waits.
let respondWith (system: string) (steps: int) (extras: Extras) (progress: string -> unit) (client: AnthropicClient) (lib: Library) (wish: string list -> unit) (embedQuery: string -> Task<float32[] option>) (onUsage: BetaMessage -> unit) (history: List<BetaMessageParam>) (question: string) : Task<Reply> =
    // count rewording attempts and missing words, then pass them on to the wishlist
    let coverCalls = ref 0
    let missingFirst = ref None
    let missing = HashSet<string>()
    let wish (ws: string list) =
        coverCalls.Value <- coverCalls.Value + 1
        if missingFirst.Value.IsNone then missingFirst.Value <- Some ws.Length
        for w in ws do missing.Add w |> ignore
        wish ws
    task {
        let messages = List<BetaMessageParam>(history)
        messages.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam(extras.Context + question))))
        let allTools = tools @ extras.Tools
        let mutable result = None
        let mutable step = 0
        let mutable usedWorld = false   // a lookup was made: the answer needs Claude to read it
        progress "Deciding what to say…"
        while result.IsNone && step < steps && not (extras.Stopped()) do
            step <- step + 1
            // fast mode is a setting only some models take, so it is left out entirely otherwise
            let p =
                if fastMode then
                    MessageCreateParams(
                        Model = model,
                        MaxTokens = 16000L,
                        System = MessageCreateParamsSystem system,
                        Messages = List.ofSeq messages,
                        Tools = allTools,
                        Thinking = BetaThinkingConfigParam(BetaThinkingConfigAdaptive()),
                        OutputConfig = BetaOutputConfig(Effort = Effort.Low, Format = outputFormat),
                        Speed = Speed.Fast,
                        Betas = [ "server-side-fallback-2026-07-01" ],
                        Fallbacks = BetaFallbacksParam(Default()),
                        // each step resends the growing conversation: cache it (cached input costs ~5%)
                        CacheControl = BetaCacheControlEphemeral())
                else
                    MessageCreateParams(
                        Model = model,
                        MaxTokens = 16000L,
                        System = MessageCreateParamsSystem system,
                        Messages = List.ofSeq messages,
                        Tools = allTools,
                        Thinking = BetaThinkingConfigParam(BetaThinkingConfigAdaptive()),
                        OutputConfig = BetaOutputConfig(Effort = Effort.Low, Format = outputFormat),
                        Betas = [ "server-side-fallback-2026-07-01" ],
                        Fallbacks = BetaFallbacksParam(Default()),
                        // each step resends the growing conversation: cache it (cached input costs ~5%)
                        CacheControl = BetaCacheControlEphemeral())
            let! resp = client.Beta.Messages.Create p
            onUsage resp
            match resp.StopReason.Raw() with
            | "tool_use" ->
                messages.Add(BetaMessageParam(BetaAssistantMessageParam(Content = BetaMessageContentParam(toParams resp))))
                // run every tool Claude asked for at once (a web lookup shouldn't hold up the others)
                let calls =
                    [ for b in resp.Content do
                        match b.TryPickToolUse() with
                        | true, tu ->
                            match tu.Name with
                            | "cover_text" ->
                                match strings tu.Input "texts" "text" with
                                | [ one ] -> progress $"Wants to say {Progress.quote one}: checking the tapes"
                                | first :: rest -> progress $"Wants to say {Progress.quote first}, or {rest.Length} other wording(s): checking the tapes"
                                | [] -> ()
                            | "find_meaning" ->
                                match strings tu.Input "meanings" "meaning" with
                                | [] -> ()
                                | ms -> progress $"""Searching for phrases that mean {ms |> List.map Progress.quote |> String.concat ", "}"""
                            | "find_phrase" ->
                                match tu.Input.TryGetValue "phrase" with
                                | true, v when v.ValueKind = JsonValueKind.String -> progress $"Looking for every recording of {Progress.quote (v.GetString())}"
                                | _ -> ()
                            | _ -> ()
                            let work =
                                match extras.Run tu.Name tu.Input with
                                | Some t -> usedWorld <- true; t
                                | None when tu.Name = "find_meaning" -> findMeaning lib embedQuery progress tu.Input
                                | None -> Task.FromResult(runTool lib wish progress tu.Name tu.Input)
                            yield tu.ID, work
                        | _ -> () ]
                let! _ = Task.WhenAll(calls |> List.map snd)
                let results = List<BetaContentBlockParam>()
                for id, work in calls do
                    let content, isErr = work.Result
                    results.Add(BetaContentBlockParam(BetaToolResultBlockParam(ToolUseID = id, Content = BetaToolResultBlockParamContent content, IsError = isErr)))
                messages.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam results)))
                // The quick way out: if one of the wordings Claude just proposed is wholly on tape, in phrases
                // (at most one single word, nothing pieced together), say it now and save a whole round trip.
                if not usedWorld then
                    let ready =
                        [ for b in resp.Content do
                            match b.TryPickToolUse() with
                            | true, tu when tu.Name = "cover_text" ->
                                for text in strings tu.Input "texts" "text" do
                                    let cover = lib.Cover text
                                    let clips = cover |> List.choose (function Choice1Of2 c -> Some c | _ -> None)
                                    let singles = clips |> List.filter _.IsSingleWord |> List.length
                                    if clips.Length = cover.Length && clips.Length >= 2 && clips.Length <= 12 && singles <= 1 && not (clips |> List.exists _.IsPieced) then
                                        yield text, clips, singles
                            | _ -> () ]
                    // of the wordings that are ready, the one that says the most (in words on tape), with the fewest lone words
                    match ready |> List.sortBy (fun (_, clips, singles) -> singles * 6 - (clips |> List.sumBy (fun c -> c.Last - c.First + 1))) |> List.tryHead with
                    | Some (text, clips, _) ->
                        progress $"Picked {clips.Length} clips from {clips |> List.map _.Source.Id |> List.distinct |> List.length} recording(s)"
                        history.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam question)))
                        history.Add(BetaMessageParam(BetaAssistantMessageParam(Content = BetaMessageContentParam(JsonSerializer.Serialize {| intended = text; clips = clips |> List.map _.Id; facts = ""; sound = "" |}))))
                        while history.Count > 20 do history.RemoveRange(0, 2)
                        result <- Some { Intended = text; Clips = clips; Facts = ""; Sound = ""; Note = None; Effort = noEffort }
                    | None -> ()
            | "refusal" ->
                result <- Some { Intended = "(Remy declined to answer that one.)"; Clips = []; Facts = ""; Sound = ""; Note = Some "refusal"; Effort = noEffort }
            | "end_turn" ->
                let reply = parseReply lib (finalText resp)
                progress $"Picked {reply.Clips.Length} clips from {reply.Clips |> List.map _.Source.Id |> List.distinct |> List.length} recording(s)"
                // Keep only plain text in long-term history.
                history.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam question)))
                history.Add(BetaMessageParam(BetaAssistantMessageParam(Content = BetaMessageContentParam(finalText resp))))
                // Remember only the last 10 exchanges, so long chats don't keep growing in cost.
                while history.Count > 20 do history.RemoveRange(0, 2)
                result <- Some reply
            | other ->
                result <- Some { Intended = "(Remy's radio cut out.)"; Clips = []; Facts = ""; Sound = ""; Note = Some $"stop_reason {other}"; Effort = noEffort }
        let reply = result |> Option.defaultValue { Intended = "(Remy got lost tuning the dial.)"; Clips = []; Facts = ""; Sound = ""; Note = Some "step limit"; Effort = noEffort }
        return { reply with Effort = { Steps = step; CoverCalls = coverCalls.Value; MissingFirst = missingFirst.Value; MissingTotal = missing.Count } }
    }

let respond (system: string) (extras: Extras) progress client lib wish embedQuery onUsage history question =
    respondWith system maxSteps extras progress client lib wish embedQuery onUsage history question

/// A JSON Schema object for structured outputs, from an anonymous record.
let jsonSchema (o: obj) =
    let e = JsonSerializer.SerializeToElement o
    Dictionary(e.EnumerateObject() |> Seq.map (fun p -> KeyValuePair(p.Name, p.Value.Clone())))

/// One structured-output call without tools (radio scripts). None if Claude didn't finish.
let writeJson (client: AnthropicClient) (system: string) (prompt: string) (schema: obj) (onUsage: BetaMessage -> unit) : Task<string option> =
    task {
        let p =
            MessageCreateParams(
                Model = model,
                MaxTokens = 6000L,
                System = MessageCreateParamsSystem system,
                Messages = [ BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam prompt)) ],
                Thinking = BetaThinkingConfigParam(BetaThinkingConfigAdaptive()),
                OutputConfig = BetaOutputConfig(Effort = Effort.Low, Format = BetaJsonOutputFormat(Schema = jsonSchema schema)),
                Betas = [ "server-side-fallback-2026-07-01" ],
                Fallbacks = BetaFallbacksParam(Default()))
        let! resp = client.Beta.Messages.Create p
        onUsage resp
        return if resp.StopReason.Raw() = "end_turn" then Some(finalText resp) else None
    }
