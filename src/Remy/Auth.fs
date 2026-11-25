/// Invite-code sign-in. Each code is an account (accounts table; only a SHA-256
/// of the code is stored). Signing in creates a 30-day session: a random token in
/// an HttpOnly, SameSite=Lax cookie, stored as a hash in the sessions table.
/// Codes are made and revoked with deploy/invites.py.
module Remy.Auth

open System
open System.Security.Cryptography
open System.Text
open Microsoft.AspNetCore.Http

type Account = { Id: int64; Label: string; DailyBudget: float option }

let cookieName = "remy_session"
let sessionDays = 30.0

let private sha (s: string) = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes s)).ToLowerInvariant()

/// Local development over plain http can turn off the Secure flag.
let private secureCookies = Environment.GetEnvironmentVariable "REMY_INSECURE_COOKIES" <> "1"

let private readAccount (r: Microsoft.Data.Sqlite.SqliteDataReader) =
    { Id = r.GetInt64 0; Label = r.GetString 1; DailyBudget = (if r.IsDBNull 2 then None else Some(r.GetDouble 2)) }

/// Exchange an invite code for a session token (None if the code is unknown or revoked).
let signIn (code: string) : (Account * string) option =
    let code = (if isNull code then "" else code).Trim().ToLowerInvariant()
    if code.Length < 8 || code.Length > 64 then None else
    use con = Db.openConn ()
    match Db.query con "SELECT id, label, daily_budget FROM accounts WHERE code_hash = $h AND revoked_at IS NULL"
            [ "$h", box (sha code) ] readAccount with
    | [] -> None
    | acct :: _ ->
        let token = Convert.ToBase64String(RandomNumberGenerator.GetBytes 32).Replace('+', '-').Replace('/', '_').TrimEnd('=')
        Db.exec con "INSERT INTO sessions(token_hash, account_id, expires_at) VALUES ($t, $a, datetime('now', $d))"
            [ "$t", box (sha token); "$a", box acct.Id; "$d", box $"+{int sessionDays} days" ]
        Db.exec con "UPDATE accounts SET last_seen_at = datetime('now') WHERE id = $a" [ "$a", box acct.Id ]
        Db.exec con "DELETE FROM sessions WHERE expires_at < datetime('now')" []
        Some(acct, token)

/// The signed-in account for this request, if any.
let account (ctx: HttpContext) : Account option =
    match ctx.Request.Cookies.TryGetValue cookieName with
    | true, token when not (String.IsNullOrEmpty token) && token.Length <= 64 ->
        use con = Db.openConn ()
        Db.query con
            """SELECT a.id, a.label, a.daily_budget FROM sessions s JOIN accounts a ON a.id = s.account_id
               WHERE s.token_hash = $t AND s.expires_at > datetime('now') AND a.revoked_at IS NULL"""
            [ "$t", box (sha token) ] readAccount
        |> List.tryHead
    | _ -> None

let setCookie (ctx: HttpContext) (token: string) =
    ctx.Response.Cookies.Append(
        cookieName, token,
        CookieOptions(HttpOnly = true, Secure = secureCookies, SameSite = SameSiteMode.Lax, Path = "/",
                      MaxAge = Nullable(TimeSpan.FromDays sessionDays), IsEssential = true))

let signOut (ctx: HttpContext) =
    match ctx.Request.Cookies.TryGetValue cookieName with
    | true, token when not (String.IsNullOrEmpty token) ->
        use con = Db.openConn ()
        Db.exec con "DELETE FROM sessions WHERE token_hash = $t" [ "$t", box (sha token) ]
    | _ -> ()
    ctx.Response.Cookies.Delete(cookieName, CookieOptions(Path = "/", Secure = secureCookies, SameSite = SameSiteMode.Lax))
