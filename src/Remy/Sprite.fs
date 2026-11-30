/// The Sprite's local API (/.sprite/api.sock). A Sprite pauses when nobody is
/// connected, which freezes background work such as the learner's transcription.
/// A "task" keeps it awake until the task expires, so long jobs hold one and
/// renew it, then release it so the Sprite can sleep again.
module Remy.Sprite

open System
open System.IO
open System.Net.Http
open System.Net.Sockets
open System.Text
open System.Threading
open System.Threading.Tasks

let private socketPath = "/.sprite/api.sock"

let private client =
    lazy (
        let handler =
            new SocketsHttpHandler(
                ConnectCallback =
                    fun _ ct ->
                        task {
                            let s = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified)
                            do! s.ConnectAsync(UnixDomainSocketEndPoint socketPath, ct)
                            return new NetworkStream(s, true) :> Stream
                        }
                        |> ValueTask<Stream>)
        new HttpClient(handler, BaseAddress = Uri "http://sprite", Timeout = TimeSpan.FromSeconds 30.0))

let available () = File.Exists socketPath

let private create (name: string) (expire: TimeSpan) =
    task {
        let body = $"{{\"name\":\"{name}\",\"expire\":\"{int expire.TotalSeconds}s\"}}"
        use content = new StringContent(body, Encoding.UTF8, "application/json")
        use! r = client.Value.PostAsync("/v1/tasks", content)
        return r.IsSuccessStatusCode
    }

let private delete (name: string) =
    task {
        use! r = client.Value.DeleteAsync($"/v1/tasks/{name}")
        return r.IsSuccessStatusCode
    }

/// Keep the Sprite awake while `work` runs: hold a task, renewing it every few
/// minutes, and delete it when the work ends. A no-op off a Sprite.
/// There is no update call, so renewal creates a replacement task under an
/// alternating name first and only then deletes the old one: the Sprite is never
/// left without a task, even if the API is slow (it can be while transcribing).
let keepAwake (name: string) (work: unit -> Task<'T>) : Task<'T> =
    task {
        if not (available ()) then
            return! work ()
        else
            let expire, renewEvery = TimeSpan.FromMinutes 10.0, TimeSpan.FromMinutes 3.0
            let mutable held: string option = None
            let mutable flip = false
            let renew () =
                task {
                    flip <- not flip
                    let next = if flip then $"{name}-a" else $"{name}-b"
                    let mutable ok = false
                    let mutable attempt = 0
                    while not ok && attempt < 3 do
                        attempt <- attempt + 1
                        try
                            let! _ = delete next // a leftover from an earlier run would make create fail
                            let! created = create next expire
                            ok <- created
                        with e -> eprintfn $"[sprite] task {next}, attempt {attempt}: {e.Message}"
                    if ok then
                        match held with
                        | Some old when old <> next ->
                            try
                                let! _ = delete old
                                ()
                            with _ -> ()
                        | _ -> ()
                        held <- Some next
                    else eprintfn $"[sprite] could not renew keep-awake task; still holding {held}"
                }
            use stop = new CancellationTokenSource()
            do! renew ()
            let renewer =
                task {
                    try
                        while not stop.IsCancellationRequested do
                            do! Task.Delay(renewEvery, stop.Token)
                            do! renew ()
                    with :? OperationCanceledException -> ()
                }
            try
                return! work ()
            finally
                stop.Cancel()
                let release () =
                    try renewer.Wait() with _ -> ()
                    for n in [ $"{name}-a"; $"{name}-b" ] do
                        try (delete n).Wait() with _ -> ()
                release ()
    }

/// Background jobs (learning a recording, forging a word) step aside while a reply is being made:
/// their processes are paused, so the reply has the whole machine, and carry on when it is done.
module Background =
    let private gate = obj ()
    let private pids = System.Collections.Generic.HashSet<int>()
    let mutable private holds = 0
    let private signal (name: string) (pid: int) =
        try (use p = System.Diagnostics.Process.Start("kill", $"-{name} {pid}") in p.WaitForExit 1000 |> ignore) with _ -> ()
    let register (pid: int) = lock gate (fun () -> pids.Add pid |> ignore; if holds > 0 then signal "STOP" pid)
    let unregister (pid: int) = lock gate (fun () -> pids.Remove pid |> ignore)
    let hold () = lock gate (fun () -> holds <- holds + 1; if holds = 1 then (for p in pids do signal "STOP" p))
    let release () = lock gate (fun () -> holds <- max 0 (holds - 1); if holds = 0 then (for p in pids do signal "CONT" p))
