/// Today's headlines for Remy FM's news bulletin, from public RSS feeds.
/// REMY_NEWS_FEEDS (comma-separated feed URLs) replaces the defaults.
///
/// When the Sprite has an Apify connector (Sprites gateway), the feeds are fetched
/// by Apify's own Cheerio Scraper actor; if that fails, Remy reads them directly.
/// The connection is found through the gateway's list, or set with REMY_APIFY_BASE_URL.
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

// ---------- Apify (sponsor connector) ----------

/// Runs in Apify's Cheerio Scraper on each feed: pull title and summary out of every item.
let private pageFunction = """async function pageFunction(context) {
  const { body, request } = context;
  const text = String(body);
  const pick = (block, tag) => {
    const m = block.match(new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)</' + tag + '>'));
    return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
  };
  const items = [];
  for (const m of text.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/g)) {
    if (items.length >= 12) break;
    items.push({ outlet: request.userData.outlet, title: pick(m[0], 'title'), summary: pick(m[0], 'description') || pick(m[0], 'summary') });
  }
  return items;
}"""

let mutable private apifyFound : (DateTime * string option) option = None

/// The Apify connector's gateway URL, if this Sprite has one (looked up at most every 10 minutes).
let private apifyBase () : Task<string option> =
    task {
        match Environment.GetEnvironmentVariable "REMY_APIFY_BASE_URL" with
        | null | "" ->
            match apifyFound with
            | Some (at, url) when DateTime.UtcNow - at < TimeSpan.FromMinutes 10.0 -> return url
            | _ ->
                let! url =
                    task {
                        if not (Sprite.available ()) then return None else
                        try
                            let! json = http.GetStringAsync "https://api.sprites.dev/v1/gateway/list"
                            use doc = Text.Json.JsonDocument.Parse json
                            return
                                doc.RootElement.GetProperty("connections").EnumerateArray()
                                |> Seq.tryFind (fun c -> c.GetProperty("provider").GetString() = "apify")
                                |> Option.map (fun c -> c.GetProperty("gateway_base_url").GetString())
                        with e ->
                            eprintfn $"news: gateway list: {e.Message}"
                            return None
                    }
                apifyFound <- Some(DateTime.UtcNow, url)
                return url
        | url -> return Some url
    }

let private apifyHttp = new HttpClient(Timeout = TimeSpan.FromSeconds 150.0)

/// The feeds, fetched by Apify's Cheerio Scraper. None if there's no connector or the run failed.
let private viaApify (feeds: (string * string) list) : Task<Headline list list option> =
    task {
        match! apifyBase () with
        | None -> return None
        | Some baseUrl ->
            try
                let input =
                    {| startUrls = feeds |> List.map (fun (outlet, url) -> {| url = url; userData = {| outlet = outlet |} |})
                       pageFunction = pageFunction
                       additionalMimeTypes = [ "application/rss+xml"; "application/atom+xml"; "application/xml"; "text/xml" ]
                       proxyConfiguration = {| useApifyProxy = false |}
                       maxRequestsPerCrawl = feeds.Length |}
                use content = new StringContent(Text.Json.JsonSerializer.Serialize input, Text.Encoding.UTF8, "application/json")
                let url = baseUrl.TrimEnd('/') + "/v2/acts/apify~cheerio-scraper/run-sync-get-dataset-items?timeout=120&memory=1024"
                use! r = apifyHttp.PostAsync(url, content)
                let! body = r.Content.ReadAsStringAsync()
                if not r.IsSuccessStatusCode then
                    eprintfn $"news: Apify returned {int r.StatusCode}: {body.Substring(0, min 300 body.Length)}"
                    return None
                else
                use doc = Text.Json.JsonDocument.Parse body
                let str (e: Text.Json.JsonElement) (name: string) =
                    match e.TryGetProperty name with
                    | true, v when v.ValueKind = Text.Json.JsonValueKind.String -> v.GetString()
                    | _ -> ""
                let items =
                    [ for e in doc.RootElement.EnumerateArray() do
                        let h = { Title = clean (str e "title"); Summary = clean (str e "summary"); Outlet = str e "outlet" }
                        if h.Title <> "" then yield h ]
                if items.Length < 3 then return None
                else return Some(items |> List.groupBy _.Outlet |> List.map snd)
            with e ->
                eprintfn $"news: Apify: {e.Message}"
                return None
    }

/// Where the last headlines came from: "Apify" or "RSS".
let mutable lastVia = ""

/// Up to 20 headlines, the outlets interleaved, duplicates dropped: through Apify when the
/// Sprite has the connector, otherwise read directly. Feeds that fail are skipped.
let fetch () : Task<Headline list> =
    task {
        let! fromApify = viaApify (feeds ())
        let! lists =
            match fromApify with
            | Some lists -> lastVia <- "Apify"; Task.FromResult(Array.ofList lists)
            | None ->
            lastVia <- "RSS"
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
