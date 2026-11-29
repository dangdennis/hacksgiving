/// Sign-in. An account is either an invite code or a registered name and password (the first
/// REMY_MAX_USERS people, 50 by default, may register; passwords are stored only as salted PBKDF2 hashes).
/// Invite codes: each code is an account (accounts table; only a SHA-256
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

let private ensureColumns =
    lazy (
        use con = Db.openConn ()
        let cols = Db.query con "PRAGMA table_info(accounts)" [] (fun r -> r.GetString 1)
        for c in [ "username"; "pass_hash"; "pass_salt" ] do
            if not (List.contains c cols) then Db.exec con $"ALTER TABLE accounts ADD COLUMN {c} TEXT" []
        Db.exec con "CREATE UNIQUE INDEX IF NOT EXISTS accounts_username ON accounts(username)" [])

/// Start a 30-day session for an account; returns the cookie token.
let private startSession (con: Microsoft.Data.Sqlite.SqliteConnection) (acct: Account) : string =
    let token = Convert.ToBase64String(RandomNumberGenerator.GetBytes 32).Replace('+', '-').Replace('/', '_').TrimEnd('=')
    Db.exec con "INSERT INTO sessions(token_hash, account_id, expires_at) VALUES ($t, $a, datetime('now', $d))"
        [ "$t", box (sha token); "$a", box acct.Id; "$d", box $"+{int sessionDays} days" ]
    Db.exec con "UPDATE accounts SET last_seen_at = datetime('now') WHERE id = $a" [ "$a", box acct.Id ]
    Db.exec con "DELETE FROM sessions WHERE expires_at < datetime('now')" []
    token

/// Exchange an invite code for a session token (None if the code is unknown or revoked).
let signIn (code: string) : (Account * string) option =
    let code = (if isNull code then "" else code).Trim().ToLowerInvariant()
    if code.Length < 8 || code.Length > 64 then None else
    use con = Db.openConn ()
    match Db.query con "SELECT id, label, daily_budget FROM accounts WHERE code_hash = $h AND revoked_at IS NULL"
            [ "$h", box (sha code) ] readAccount with
    | [] -> None
    | acct :: _ -> Some(acct, startSession con acct)

// ---- registered accounts: a name and a password ----
let maxUsers = match Int32.TryParse(Environment.GetEnvironmentVariable "REMY_MAX_USERS") with | true, n when n >= 0 -> n | _ -> 50
/// What a registered account may spend a day (USD).
let private userBudget = 1.0
let private cleanName (name: string) = (if isNull name then "" else name).Trim().ToLowerInvariant()
let private goodName (n: string) = n.Length >= 3 && n.Length <= 20 && n |> Seq.forall (fun c -> (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c = '_')
let private hashPassword (password: string) (salt: byte[]) =
    Convert.ToHexString(Rfc2898DeriveBytes.Pbkdf2(Encoding.UTF8.GetBytes password, salt, 210000, HashAlgorithmName.SHA256, 32))

/// How many of the places are left.
let placesLeft () =
    ensureColumns.Force()
    use con = Db.openConn ()
    let taken = Db.query con "SELECT COUNT(*) FROM accounts WHERE username IS NOT NULL AND revoked_at IS NULL" [] (fun r -> r.GetInt32 0) |> List.head
    max 0 (maxUsers - taken)

/// Create an account and sign it in. Error: a sentence for the visitor.
let register (name: string) (password: string) : Result<Account * string, string> =
    ensureColumns.Force()
    let name = cleanName name
    let password = if isNull password then "" else password
    if not (goodName name) then Error "Pick a name of 3 to 20 letters, numbers or underscores."
    elif password.Length < 8 || password.Length > 100 then Error "Pick a password of at least 8 characters."
    else
    use con = Db.openConn ()
    use tx = con.BeginTransaction()
    let count sql ps = Db.query con sql ps (fun r -> r.GetInt32 0) |> List.head
    if count "SELECT COUNT(*) FROM accounts WHERE username = $u" [ "$u", box name ] > 0 then Error "That name is taken."
    elif count "SELECT COUNT(*) FROM accounts WHERE username IS NOT NULL AND revoked_at IS NULL" [] >= maxUsers then Error "All the places are taken."
    else
        let salt = RandomNumberGenerator.GetBytes 16
        Db.exec con "INSERT INTO accounts(label, code_hash, daily_budget, username, pass_hash, pass_salt) VALUES ($l, $c, $b, $u, $h, $s)"
            [ "$l", box name; "$c", box ("user:" + name); "$b", box userBudget; "$u", box name
              "$h", box (hashPassword password salt); "$s", box (Convert.ToHexString salt) ]
        let acct = Db.query con "SELECT id, label, daily_budget FROM accounts WHERE username = $u" [ "$u", box name ] readAccount |> List.head
        let token = startSession con acct
        tx.Commit()
        Ok(acct, token)

/// Sign a registered account in with its name and password.
let signInUser (name: string) (password: string) : (Account * string) option =
    ensureColumns.Force()
    let name = cleanName name
    if not (goodName name) || isNull password || password.Length > 100 then None else
    use con = Db.openConn ()
    match Db.query con "SELECT id, label, daily_budget, pass_hash, pass_salt FROM accounts WHERE username = $u AND revoked_at IS NULL" [ "$u", box name ]
            (fun r -> readAccount r, r.GetString 3, r.GetString 4) with
    | (acct, hash, salt) :: _ when CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(hashPassword password (Convert.FromHexString salt)), Encoding.ASCII.GetBytes hash) ->
        Some(acct, startSession con acct)
    | _ -> None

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
