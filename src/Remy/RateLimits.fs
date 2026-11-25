/// Per-visitor rate limits, so a public Remy can't run up the Claude bill.
/// Limits come from environment variables so they can be changed without a rebuild.
module Remy.RateLimits

open System
open System.Threading.RateLimiting
open System.Threading.Tasks
open Microsoft.AspNetCore.Builder
open Microsoft.AspNetCore.Http
open Microsoft.AspNetCore.RateLimiting
open Microsoft.Extensions.DependencyInjection

let private envInt name (fallback: int) =
    match Environment.GetEnvironmentVariable name with
    | null | "" -> fallback
    | s -> match Int32.TryParse s with | true, v when v > 0 -> v | _ -> fallback

let askPerHour = envInt "REMY_ASK_PER_HOUR" 10
let askPerDayTotal = envInt "REMY_ASK_PER_DAY_TOTAL" 300
let sayPerMinute = envInt "REMY_SAY_PER_MINUTE" 20
let maxMessageChars = envInt "REMY_MAX_MESSAGE_CHARS" 300

/// The visitor's address. Behind the Sprite proxy the TCP peer is the proxy, so
/// use the client IP the proxy reports. For X-Forwarded-For take the right-most
/// entry: that is the one the proxy added, while earlier ones can be forged.
let visitorIp (ctx: HttpContext) =
    let header (name: string) =
        match ctx.Request.Headers.TryGetValue name with
        | true, v when not (String.IsNullOrWhiteSpace(string v)) -> Some(string v)
        | _ -> None
    header "Fly-Client-IP"
    |> Option.orElse (header "X-Forwarded-For" |> Option.map (fun v -> (v.Split ',' |> Array.last).Trim()))
    |> Option.defaultWith (fun () -> string ctx.Connection.RemoteIpAddress)

/// Signed-in requests are limited per account; others per IP address.
let visitor (ctx: HttpContext) =
    match Auth.account ctx with
    | Some a -> $"account:{a.Id}"
    | None -> "ip:" + visitorIp ctx

let private rejected (ctx: OnRejectedContext) (_: Threading.CancellationToken) : ValueTask =
    // Fixed windows report when they reopen; sliding windows don't, so say so vaguely.
    let wait, when' =
        match ctx.Lease.TryGetMetadata(MetadataName.RetryAfter) with
        | true, ra when ra.TotalMinutes < 90.0 -> ra, $"in about {max 1 (int (ceil ra.TotalMinutes))} minute(s)"
        | true, ra -> ra, $"in about {int (ceil ra.TotalHours)} hour(s)"
        | _ -> TimeSpan.FromMinutes 10.0, "in a little while"
    ctx.HttpContext.Response.Headers.RetryAfter <- string (int wait.TotalSeconds)
    ValueTask(
        ctx.HttpContext.Response.WriteAsJsonAsync
            {| error = $"Remy's batteries are low. Try again {when'}."
               retry_after_seconds = int wait.TotalSeconds |})

let add (services: IServiceCollection) =
    services.AddRateLimiter(fun o ->
        o.RejectionStatusCode <- StatusCodes.Status429TooManyRequests
        o.OnRejected <- Func<OnRejectedContext, Threading.CancellationToken, ValueTask> rejected

        // Questions cost Claude credits: a sliding hour per visitor...
        o.AddPolicy("ask", Func<HttpContext, RateLimitPartition<string>>(fun ctx ->
            RateLimitPartition.GetSlidingWindowLimiter(visitor ctx, fun _ ->
                SlidingWindowRateLimiterOptions(
                    PermitLimit = askPerHour, Window = TimeSpan.FromHours 1.0,
                    SegmentsPerWindow = 12, QueueLimit = 0, AutoReplenishment = true))))
        |> ignore

        // ...and a daily ceiling across all visitors.
        o.GlobalLimiter <-
            PartitionedRateLimiter.Create<HttpContext, string>(fun ctx ->
                if ctx.Request.Path.StartsWithSegments(PathString "/api/ask") then
                    RateLimitPartition.GetFixedWindowLimiter("all-visitors", fun _ ->
                        FixedWindowRateLimiterOptions(
                            PermitLimit = askPerDayTotal, Window = TimeSpan.FromDays 1.0,
                            QueueLimit = 0, AutoReplenishment = true))
                else
                    RateLimitPartition.GetNoLimiter "unlimited")

        // Sign-in attempts, per IP: codes are long and random, but don't allow guessing at speed.
        o.AddPolicy("signin", Func<HttpContext, RateLimitPartition<string>>(fun ctx ->
            RateLimitPartition.GetFixedWindowLimiter(visitorIp ctx, fun _ ->
                FixedWindowRateLimiterOptions(
                    PermitLimit = 10, Window = TimeSpan.FromMinutes 15.0, QueueLimit = 0, AutoReplenishment = true))))
        |> ignore

        // "Repeat after me" is free but uses CPU for ffmpeg.
        o.AddPolicy("say", Func<HttpContext, RateLimitPartition<string>>(fun ctx ->
            RateLimitPartition.GetFixedWindowLimiter(visitor ctx, fun _ ->
                FixedWindowRateLimiterOptions(
                    PermitLimit = sayPerMinute, Window = TimeSpan.FromMinutes 1.0,
                    QueueLimit = 0, AutoReplenishment = true))))
        |> ignore)
    |> ignore
