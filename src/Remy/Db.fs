/// Access to data/remy.db, the SQLite database shared with the Python corpus
/// tools (corpus/db.py owns the schema; the corpus scripts always run first).
module Remy.Db

open System
open Microsoft.Data.Sqlite

let mutable path = "data/remy.db"

let openConn () =
    let con = new SqliteConnection($"Data Source={path};Cache=Shared")
    con.Open()
    use cmd = con.CreateCommand()
    cmd.CommandText <- "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=30000;"
    cmd.ExecuteNonQuery() |> ignore
    con

let command (con: SqliteConnection) (sql: string) (args: (string * obj) list) =
    let cmd = con.CreateCommand()
    cmd.CommandText <- sql
    for name, value in args do
        cmd.Parameters.AddWithValue(name, (if isNull value then box DBNull.Value else value)) |> ignore
    cmd

let exec con sql args =
    use cmd = command con sql args
    cmd.ExecuteNonQuery() |> ignore

/// Run a query and map every row.
let query (con: SqliteConnection) sql args (map: SqliteDataReader -> 'T) : 'T list =
    use cmd = command con sql args
    use r = cmd.ExecuteReader()
    [ while r.Read() do yield map r ]
