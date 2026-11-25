/// Today's headlines for Remy FM's news bulletin, from public RSS feeds.
/// REMY_NEWS_FEEDS (comma-separated feed URLs) replaces the defaults.
module Remy.News

open System
open System.Net.Http
open System.Text.RegularExpressions
open System.Threading.Tasks
open System.Xml
open System.Xml.Linq

type Headline = { Title: string; Summary: string; Outlet: string }

let private defaults = [ "NPR", "https://feeds.npr.org/1001/rss.xml"; "BBC News", "https://feeds.bbci.co.uk/news/rss.xml" ]

let private feeds () =
    match Environment.GetEnvironmentVariable "REMY_NEWS_FEEDS" with
    | null | "" -> defaults
    | s -> [ for u in s.Split(',', StringSplitOptions.RemoveEmptyEntries ||| StringSplitOptions.TrimEntries) -> Uri(u).Host, u ]

let private http =
    let c = new HttpClient(Timeout = TimeSpan.FromSeconds 15.0)
    c.DefaultRequestHeaders.UserAgent.ParseAdd "RemyFM/1.0 (+news bulletin for a hobby radio robot)"
    c

let private markup = Regex("<[^>]+>", RegexOptions.Compiled)
let private spaces = Regex(@"\s+", RegexOptions.Compiled)
let private clean (s: string) =
    let t = spaces.Replace(Net.WebUtility.HtmlDecode(markup.Replace(s, " ")), " ").Trim()
    if t.Length > 300 then t.Substring(0, 300) + "…" else t

/// Items of an RSS or Atom feed (no DTDs, no external entities).
let private parse (outlet: string) (xml: string) =
    let settings = XmlReaderSettings(DtdProcessing = DtdProcessing.Ignore, XmlResolver = null)
    use reader = XmlReader.Create(new IO.StringReader(xml), settings)
    let doc = XDocument.Load reader
    doc.Descendants()
    |> Seq.filter (fun e -> e.Name.LocalName = "item" || e.Name.LocalName = "entry")
    |> Seq.truncate 12
    |> Seq.map (fun item ->
        let child name =
            item.Elements() |> Seq.tryFind (fun e -> e.Name.LocalName = name) |> Option.map _.Value |> Option.defaultValue ""
        let summary = match child "description" with "" -> child "summary" | d -> d
        { Title = clean (child "title"); Summary = clean summary; Outlet = outlet })
    |> Seq.filter (fun h -> h.Title <> "")
    |> List.ofSeq

/// Up to 20 headlines, the outlets interleaved, duplicates dropped. Feeds that fail are skipped.
let fetch () : Task<Headline list> =
    task {
        let! lists =
            feeds ()
            |> List.map (fun (outlet, url) ->
                task {
                    try
                        let! xml = http.GetStringAsync(url: string)
                        return parse outlet xml
                    with e ->
                        eprintfn $"news: {url}: {e.Message}"
                        return []
                })
            |> Task.WhenAll
        let all = [ for i in 0 .. 11 do for l in lists do if i < l.Length then yield l[i] ]
        return all |> List.distinctBy (fun h -> h.Title.ToLowerInvariant()) |> List.truncate 20
    }
