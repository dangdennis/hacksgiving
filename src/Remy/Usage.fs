/// What Remy spends on Claude, and the daily budgets that cap it.
/// Every Claude call (replies and the learner) is recorded in the usage table
/// with its tokens and an estimated cost. Before spending, callers check:
///  - the whole app's daily budget   (REMY_DAILY_USD, default $5)
///  - the account's daily budget      (accounts.daily_budget, else REMY_USER_DAILY_USD, default $0.50)
///  - the learner's share of the day  (REMY_LEARNER_DAILY_USD, default $1.50)
///  - the radio's share of the day    (REMY_RADIO_DAILY_USD, default $1: news bulletins and show episodes)
/// Your Anthropic Console spend limit remains the hard backstop.
module Remy.Usage

open System
open Anthropic.Models.Beta.Messages

let private envUsd name (fallback: float) =
    match Double.TryParse(Environment.GetEnvironmentVariable name, Globalization.NumberStyles.Float, Globalization.CultureInfo.InvariantCulture) with
    | true, v when v >= 0.0 -> v
    | _ -> fallback

let dailyUsd = envUsd "REMY_DAILY_USD" 5.0
let userDailyUsd = envUsd "REMY_USER_DAILY_USD" 0.5
let learnerDailyUsd = envUsd "REMY_LEARNER_DAILY_USD" 1.5
let radioDailyUsd = envUsd "REMY_RADIO_DAILY_USD" 1.0

/// USD per million tokens: (input, output, cache read, cache write). Estimates for budgeting;
/// a request a fallback model served is still priced as the requested model.
let private prices (model: string) =
    if model.StartsWith "claude-opus-5-5" && Environment.GetEnvironmentVariable "REMY_FAST" <> "0" then 8.0, 40.0, 0.40, 10.0   // fast mode: twice the price
    elif model.StartsWith "claude-opus-5-5" then 4.0, 20.0, 0.20, 5.0
    elif model.StartsWith "claude-sonnet-5-5" then 2.0, 10.0, 0.10, 2.5
    elif model.StartsWith "claude-haiku-5-5" then 0.10, 0.50, 0.01, 0.125
    else 5.0, 25.0, 0.50, 6.25 // unknown: assume a pricier model

let cost (model: string) (u: BetaUsage) =
    let pin, pout, pread, pwrite = prices model
    let n (x: Nullable<int64>) = if x.HasValue then float x.Value else 0.0
    // web searches (World.fs look_up) are billed per search, on top of the tokens they read
    let searches = match u.ServerToolUse with | null -> 0.0 | s -> float s.WebSearchRequests
    (float u.InputTokens * pin + float u.OutputTokens * pout
     + n u.CacheReadInputTokens * pread + n u.CacheCreationInputTokens * pwrite) / 1e6
    + searches * 0.01

/// Record one Claude call. accountId = None for the learner.
let record (accountId: int64 option) (kind: string) (model: string) (msg: BetaMessage) =
    try
        let u = msg.Usage
        let n (x: Nullable<int64>) = if x.HasValue then x.Value else 0L
        use con = Db.openConn ()
        Db.exec con
            """INSERT INTO usage(account_id, kind, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
               VALUES ($a, $k, $m, $i, $o, $cr, $cw, $c)"""
            [ "$a", (match accountId with Some a -> box a | None -> null); "$k", box kind; "$m", box model
              "$i", box u.InputTokens; "$o", box u.OutputTokens
              "$cr", box (n u.CacheReadInputTokens); "$cw", box (n u.CacheCreationInputTokens)
              "$c", box (cost model u) ]
    with e -> eprintfn $"usage: could not record: {e.Message}"

let private spent (sql: string) (args: (string * obj) list) =
    use con = Db.openConn ()
    Db.query con sql args (fun r -> if r.IsDBNull 0 then 0.0 else r.GetDouble 0) |> List.head

let spentToday () = spent "SELECT sum(cost_usd) FROM usage WHERE at >= date('now')" []
let spentTodayBy (accountId: int64) = spent "SELECT sum(cost_usd) FROM usage WHERE at >= date('now') AND account_id = $a" [ "$a", box accountId ]
let learnerSpentToday () = spent "SELECT sum(cost_usd) FROM usage WHERE at >= date('now') AND kind = 'learner'" []

let budgetFor (acct: Auth.Account) = defaultArg acct.DailyBudget userDailyUsd

/// Why this account can't ask right now, if it can't.
let blockReason (acct: Auth.Account) =
    if spentToday () >= dailyUsd then Some "Remy has done all its talking for today (the daily budget is used up). Try again tomorrow!"
    elif spentTodayBy acct.Id >= budgetFor acct then Some "You've used today's share of Remy's talking time. Come back tomorrow!"
    else None

let learnerMayRun () = spentToday () < dailyUsd && learnerSpentToday () < learnerDailyUsd

let radioSpentToday () = spent "SELECT sum(cost_usd) FROM usage WHERE at >= date('now') AND kind = 'radio'" []
let radioMayRun () = spentToday () < dailyUsd && radioSpentToday () < radioDailyUsd
