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
        new HttpClient(handler, BaseAddress = Uri "http://sprite", Timeout = TimeSpan.FromSeconds 10.0))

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

/// Keep the Sprite awake while `work` runs: hold task `name`, renewing it every
/// few minutes, and delete it when the work ends. A no-op off a Sprite.
let keepAwake (name: string) (work: unit -> Task<'T>) : Task<'T> =
    task {
        if not (available ()) then
            return! work ()
        else
            let expire, renewEvery = TimeSpan.FromMinutes 10.0, TimeSpan.FromMinutes 4.0
            let renew () =
                task {
                    try
                        let! _ = delete name // there is no update call: replace the task
                        let! ok = create name expire
                        if not ok then eprintfn $"[sprite] could not hold task {name}"
                    with e -> eprintfn $"[sprite] task {name}: {e.Message}"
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
                renewer.Wait()
                try (delete name).Wait() with _ -> ()
    }
