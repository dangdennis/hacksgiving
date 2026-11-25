/// Remy's mood for each reply, decided by TypeSafe AI's System One model (Jev),
/// reached through the Sprites TypeSafe connector. Jev answers yes/no ("noul")
/// questions with a confidence from 0 to 1; those confidences drive the robot's
/// eyes and pose (robot.js), its gear speed, and which gestures play between
/// phrases (warm moments warble, technical ones glitch). If Jev can't be reached
/// in time, Remy carries on with a neutral mood.
module Remy.Mood

open System
open System.Net.Http
open System.Text
open System.Text.Json

type Mood =
    { mood: string        // curious | happy | shy | proud | confused | sleepy | excited
      intensity: float    // confidence in that mood
      energy: float       // 0 calm .. 1 lively
      warm: float         // emotional, human moment
      digital: float      // technical, machine-ish topic
      by: string }        // "typesafe" or "fallback"

let neutral = { mood = "curious"; intensity = 0.5; energy = 0.55; warm = 0.3; digital = 0.3; by = "fallback" }

let private baseUrl = Environment.GetEnvironmentVariable "REMY_TYPESAFE_BASE_URL"
let private http = new HttpClient(Timeout = TimeSpan.FromSeconds 8.0)

let private moods = [ "curious"; "happy"; "shy"; "proud"; "confused"; "sleepy"; "excited" ]

let private questions =
    dict [
        for m in moods -> $"is_{m}", {| ``type`` = "noul"; instructions = $"Does the robot's answer sound {m}?" |}
        "is_energetic", {| ``type`` = "noul"; instructions = "Is the robot's answer lively and energetic rather than calm?" |}
        "is_warm", {| ``type`` = "noul"; instructions = "Is this a warm, emotional, human moment?" |}
        "is_digital", {| ``type`` = "noul"; instructions = "Is the topic technical, mechanical or about machines and computers?" |} ]

/// Ask Jev about this exchange. Never throws: falls back to a neutral mood.
let decide (question: string) (caption: string) : Threading.Tasks.Task<Mood> =
    task {
        if String.IsNullOrEmpty baseUrl then return neutral else
        try
            let state = $"A visitor asked Remy, a small, earnest robot: \"{question}\" Remy answered: \"{caption}\""
            let body = JsonSerializer.Serialize {| model = "jev-latest"; state = state; questions = questions |}
            use content = new StringContent(body, Encoding.UTF8, "application/json")
            use! r = http.PostAsync(baseUrl.TrimEnd('/') + "/v1/systemone", content)
            if not r.IsSuccessStatusCode then
                eprintfn $"mood: TypeSafe answered {int r.StatusCode}"
                return neutral
            else
            let! json = r.Content.ReadAsStringAsync()
            use doc = JsonDocument.Parse json
            let answers = doc.RootElement.GetProperty "answers"
            let score (k: string) =
                match answers.TryGetProperty k with
                | true, a -> (match a.TryGetProperty "noul" with | true, v when v.ValueKind = JsonValueKind.Number -> v.GetDouble() | _ -> 0.0)
                | _ -> 0.0
            let best, conf = moods |> List.map (fun m -> m, score $"is_{m}") |> List.maxBy snd
            return
                { mood = (if conf < 0.2 then "curious" else best)
                  intensity = Math.Round(conf, 2)
                  energy = Math.Round(score "is_energetic", 2)
                  warm = Math.Round(score "is_warm", 2)
                  digital = Math.Round(score "is_digital", 2)
                  by = "typesafe" }
        with e ->
            eprintfn $"mood: {e.Message}"
            return neutral
    }
