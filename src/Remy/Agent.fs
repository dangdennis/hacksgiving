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

/// Steps 2-5: how to build a line from the clip library (shared by Remy and the radio hosts).
let private craftText = """2. Call cover_text with that sentence to see which phrases exist in the library and which words are missing.
3. Rework the sentence around missing words: synonyms, simpler words, or a different phrasing that conveys the gist.
   Use find_meaning to find whole recorded phrases that mean what you want ("I am scared" -> "I am afraid"):
   natural recorded phrases sound far better than words chopped apart. Call cover_text again as needed, and use
   find_phrase to pick between recordings of the same words (different voices).
4. Use phrases of two or more words. Single-word clips are hard to hear when cut out of speech, so reword until
   cover_text returns few or none of them (they are marked "single_word": true). Never use a lone function word
   such as "my", "a", "the", "to" or "I"; at most two single content words per reply, and only when nothing else
   works. Broken grammar is fine and in character, but the listener must still get the meaning. Aim for 3 to 10 clips.
5. Finish with the JSON reply. "clips" is the clip ids in playback order. "intended" is a caption for the spliced
   audio: what those clips together mean, in plain English, in {speaker}'s voice. It must match the audio: say only what
   the clips convey, with nothing added, even if you wanted to say more. Keep it about as long as the audio. Do not
   mention the clip library, recordings or missing words in it.
Only use clip ids that a tool returned in this conversation."""

let private craft (speaker: string) = craftText.Replace("{speaker}", speaker)

let private remyIntro = """You are Remy, a small, earnest robot whose voice box is broken. You cannot speak on your own.
You can only talk by playing back snippets of old public-domain recordings: radio broadcasts, audiobooks, speeches and
mission audio. Your reply is built entirely from those clips, spliced together with bursts of radio static.

For each message:
1. Decide what you want to say: a short, genuinely helpful answer, one or two sentences, in your warm, eager character.
"""

let systemPrompt = remyIntro + craft "Remy"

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
        Description = "Find recorded phrases that MEAN roughly what you want to say, even in different words (meaning search over every natural phrase in the library). Use it when cover_text leaves words missing or chops a sentence into single words: e.g. 'I am scared' finds 'I am afraid'. Returns up to 8 phrases with clip ids, similarity (0-1) and surrounding context; check the context so a fragment still makes sense.",
        Strict = true,
        InputSchema = inputSchema {| meaning = {| ``type`` = "string"; description = "What you want to express, in plain words." |} |} [| "meaning" |])
      BetaTool(
        Name = "cover_text",
        Description = "Split a sentence into phrases that exist in the clip library, using as few single-word clips as possible. Returns each phrase with a clip id (single-word clips are flagged), and lists words that exist nowhere in the library.",
        Strict = true,
        InputSchema = inputSchema {| text = {| ``type`` = "string"; description = "What you want to say." |} |} [| "text" |])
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
                                clips = {| ``type`` = "array"; items = {| ``type`` = "string" |} |} |}
                      "required", schema [| "intended"; "clips" |]
                      "additionalProperties", schema false ]))

let private clipJson (lib: Library) (c: Clip) =
    {| id = c.Id; text = c.Text; context = lib.Context c; source = c.Source.Title; seconds = Math.Round(c.End - c.Start, 2) |}

/// `wish` receives words Claude wanted but the library lacks, so Remy can learn them.
/// "A Christmas Carol" rather than its full chapter title, for progress lines.
let private shortTitle (title: string) = (title.Split([| ','; ':'; '(' |], 2)[0]).Trim()

/// `note` receives a one-line summary of what the tool found, for the progress display.
let runTool (lib: Library) (wish: string list -> unit) (note: string -> unit) (name: string) (input: IReadOnlyDictionary<string, JsonElement>) : string * bool =
    try
        match name with
        | "cover_text" ->
            let cover = lib.Cover(input["text"].GetString())
            let missing = cover |> List.choose (function Choice2Of2 w -> Some w | _ -> None)
            missing |> wish
            let clipCount = cover |> List.filter (function Choice1Of2 _ -> true | _ -> false) |> List.length
            note (match missing with
                  | [] -> $"Every word is on tape, in {clipCount} clips"
                  | ws -> $"""Not on any tape: {ws |> List.truncate 4 |> String.concat ", "}""")
            let parts =
                cover
                |> List.map (function
                    | Choice1Of2 c when c.IsSingleWord -> box {| phrase = c.Text; clip = c.Id; single_word = true |}
                    | Choice1Of2 c -> box {| phrase = c.Text; clip = c.Id |}
                    | Choice2Of2 w -> box {| missing = w |})
            JsonSerializer.Serialize parts, false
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
        let meaning = match input.TryGetValue "meaning" with | true, v -> v.GetString() | _ -> ""
        if String.IsNullOrWhiteSpace meaning then return "Say what you want to express.", true
        elif lib.PhraseCount = 0 then return "Meaning search isn't available right now; use cover_text and find_phrase.", false
        else
        match! embedQuery meaning with
        | None -> return "Meaning search isn't available right now; use cover_text and find_phrase.", false
        | Some q ->
            let hits =
                lib.Meaning(q, 8)
                |> List.map (fun (c, score) ->
                    {| clip = c.Id; text = c.Text; similarity = Math.Round(float score, 2); context = lib.Context c; source = c.Source.Title |})
            match hits with
            | h :: _ -> note $"Closest: {Progress.quote h.text} ({shortTitle h.source})"
            | [] -> ()
            return JsonSerializer.Serialize hits, false
    }

type ReplyEffort = { Steps: int; CoverCalls: int; MissingFirst: int option; MissingTotal: int }

type Reply = { Intended: string; Clips: Clip list; Note: string option; Effort: ReplyEffort }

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
      Note = if dropped > 0 then Some $"{dropped} invalid clip id(s) dropped" else None
      Effort = noEffort }

/// `history` holds earlier turns as plain text; it is extended with this turn.
/// `progress` receives what Remy is doing, step by step, for the page to show while it waits.
let respondWith (system: string) (steps: int) (progress: string -> unit) (client: AnthropicClient) (lib: Library) (wish: string list -> unit) (embedQuery: string -> Task<float32[] option>) (onUsage: BetaMessage -> unit) (history: List<BetaMessageParam>) (question: string) : Task<Reply> =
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
        messages.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam question)))
        let mutable result = None
        let mutable step = 0
        progress "Deciding what to say…"
        while result.IsNone && step < steps do
            step <- step + 1
            let p =
                MessageCreateParams(
                    Model = model,
                    MaxTokens = 16000L,
                    System = MessageCreateParamsSystem system,
                    Messages = List.ofSeq messages,
                    Tools = tools,
                    Thinking = BetaThinkingConfigParam(BetaThinkingConfigAdaptive()),
                    OutputConfig = BetaOutputConfig(Effort = Effort.Medium, Format = outputFormat),
                    Betas = [ "server-side-fallback-2026-07-01" ],
                    Fallbacks = BetaFallbacksParam(Default()),
                    // each step resends the growing conversation: cache it (cached input costs ~5%)
                    CacheControl = BetaCacheControlEphemeral())
            let! resp = client.Beta.Messages.Create p
            onUsage resp
            match resp.StopReason.Raw() with
            | "tool_use" ->
                messages.Add(BetaMessageParam(BetaAssistantMessageParam(Content = BetaMessageContentParam(toParams resp))))
                let results = List<BetaContentBlockParam>()
                for b in resp.Content do
                    match b.TryPickToolUse() with
                    | true, tu ->
                        let arg (k: string) = match tu.Input.TryGetValue k with | true, v when v.ValueKind = JsonValueKind.String -> v.GetString() | _ -> ""
                        match tu.Name with
                        | "cover_text" -> progress $"""Wants to say {Progress.quote (arg "text")}: checking the tapes"""
                        | "find_meaning" -> progress $"""Searching for anything that means {Progress.quote (arg "meaning")}"""
                        | "find_phrase" -> progress $"""Looking for every recording of {Progress.quote (arg "phrase")}"""
                        | _ -> ()
                        let! content, isErr =
                            if tu.Name = "find_meaning" then findMeaning lib embedQuery progress tu.Input
                            else Task.FromResult(runTool lib wish progress tu.Name tu.Input)
                        results.Add(BetaContentBlockParam(BetaToolResultBlockParam(ToolUseID = tu.ID, Content = BetaToolResultBlockParamContent content, IsError = isErr)))
                    | _ -> ()
                messages.Add(BetaMessageParam(BetaUserMessageParam(Content = BetaMessageContentParam results)))
            | "refusal" ->
                result <- Some { Intended = "(Remy declined to answer that one.)"; Clips = []; Note = Some "refusal"; Effort = noEffort }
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
                result <- Some { Intended = "(Remy's radio cut out.)"; Clips = []; Note = Some $"stop_reason {other}"; Effort = noEffort }
        let reply = result |> Option.defaultValue { Intended = "(Remy got lost tuning the dial.)"; Clips = []; Note = Some "step limit"; Effort = noEffort }
        return { reply with Effort = { Steps = step; CoverCalls = coverCalls.Value; MissingFirst = missingFirst.Value; MissingTotal = missing.Count } }
    }

let respond progress client lib wish embedQuery onUsage history question =
    respondWith systemPrompt maxSteps progress client lib wish embedQuery onUsage history question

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
