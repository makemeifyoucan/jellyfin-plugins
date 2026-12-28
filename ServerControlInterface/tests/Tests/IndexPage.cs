// ---------------- The edited index.html, as devices get it
// The page goes out as Jellyfin's own would: compressed by Jellyfin's response compression as the device asks (Brotli,
// gzip or plain), with a weak ETag from the edited page's bytes, and as a 304 to a device that has it already. A request
// marked X-Outer goes through StripsLikeAnOuterPlugin first, standing for a plugin wrapping index.html the same way
// outside this one (DogEar, Home Load Probe): it takes off Accept-Encoding and If-None-Match before this one sees them.
// One marked X-Vary-Hint gets a Vary from outside the edit (VariesOnAHint), and one marked X-Answer gets an answer from
// inside it that isn't the plain page (AnswersInside). After Web Client Fixes' tests of its own page edit.
using System.IO.Compression;
using System.Net;
using System.Text;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using Jellyfin.Plugin.ServerControlInterface.Web;
using MediaBrowser.Common.Plugins;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

static class IndexPage
{
    // jellyfin-web's page is about 6 KB: preload links make this one big enough for compression to show.
    private static readonly string Page = "<!DOCTYPE html><html><head><meta charset=\"utf-8\">"
        + string.Concat(Enumerable.Repeat("<link rel=\"preload\" href=\"chunk.js\" as=\"script\">", 60))
        + "<script defer src=\"main.jellyfin.bundle.js\"></script></head><body><div id=\"reactRoot\"></div></body></html>";

    public static async Task Run(Action<string, bool, string?> check)
    {
        var root = Directory.CreateTempSubdirectory("sci-index-").FullName;
        try
        {
            await Checks(check, root);
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    private static async Task Checks(Action<string, bool, string?> check, string root)
    {
        var someTag = ScriptInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page));
        var someStrong = someTag.Substring(2); // the same tag without W/, as a device or proxy may send it back
        check("page: the ETag is weak (Brotli, gzip and plain share it), \"sci-\" and 16 hex digits of the page's SHA-256, and another page has another",
            System.Text.RegularExpressions.Regex.IsMatch(someTag, "^W/\"sci-[0-9a-f]{16}\"$") && someTag != ScriptInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page + " ")), someTag);
        check("page: If-None-Match parsed with care: tabs and a comma inside a tag are read right; junk, an unclosed quote or a bare tag match nothing",
            ScriptInjectionStartupFilter.NoneMatchHas("\t\"a,b\" ,\t" + someTag, someTag) && !ScriptInjectionStartupFilter.NoneMatchHas("junk, " + someTag, someTag)
            && !ScriptInjectionStartupFilter.NoneMatchHas("\"open", someTag) && !ScriptInjectionStartupFilter.NoneMatchHas(someStrong.Trim('"'), someTag)
            && !ScriptInjectionStartupFilter.NoneMatchHas(string.Empty, someTag) && ScriptInjectionStartupFilter.NoneMatchHas(someStrong, someTag), null);

        // The plugin registered as Jellyfin registers it, inside a plugin that edits the page the same way.
        var web = Path.Combine(root, "web");
        Directory.CreateDirectory(web);
        File.WriteAllText(Path.Combine(web, "index.html"), Page);
        var (app, baseUrl) = await TwoCopies.Host(web, TwoCopies.PathsIn(root), Fake<IPluginManager>.Of((_, _) => null), [typeof(Plugin).Assembly],
            services => services.AddTransient<IStartupFilter, StripsLikeAnOuterPlugin>().AddSingleton<IStartupFilter>(VariesOnAHint()),
            services => services.AddSingleton<IStartupFilter>(AnswersInside()));
        try
        {
            await PageChecks(check, app, baseUrl);
        }
        finally
        {
            await app.StopAsync();
            await app.DisposeAsync();
        }

        await StartChecks(check, web, root);
    }

    // A page opened while Jellyfin starts: it sends its web files then, and refuses the rest.
    private static async Task StartChecks(Action<string, bool, string?> check, string web, string root)
    {
        var ready = false;
        var (app, baseUrl) = await TwoCopies.Host(web, TwoCopies.PathsIn(root), Fake<IPluginManager>.Of((_, _) => null), [typeof(Plugin).Assembly], ready: () => Volatile.Read(ref ready));
        try
        {
            var maintenance = app.Services.GetRequiredService<MaintenanceService>();
            var usual = Edited(maintenance);
            using var http = new HttpClient { BaseAddress = new Uri(baseUrl + "/web/"), Timeout = TimeSpan.FromSeconds(20) };
            var (opened, raw) = await Load(http, string.Empty, ScriptInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(usual)));
            var page = Encoding.UTF8.GetString(raw);
            check("page: opened while Jellyfin starts, it asks for the script by an address no device has kept, also on a device that has the usual page",
                page == Edited(maintenance, starting: true) && !page.Contains("v=", StringComparison.Ordinal), $"{(int)opened.StatusCode} {page}");
            var address = System.Text.RegularExpressions.Regex.Match(page, "src=\"([^\"]*sci\\.js[^\"]*)\"").Groups[1].Value;
            var wait = app.Services.GetServices<IStartupFilter>().OfType<WaitForStart>().Single();
            wait.ReadyWait = TimeSpan.FromMilliseconds(300);
            using var late = await http.GetAsync(address);
            check("page: in a start longer than the wait, its script is sent all the same", late.StatusCode == HttpStatusCode.OK
                && (await late.Content.ReadAsByteArrayAsync()).AsSpan().SequenceEqual(PageScript.Get()!.Plain) && late.Content.Headers.ContentType?.MediaType == "application/javascript",
                $"{(int)late.StatusCode} {late.Content.Headers.ContentType}");
            wait.ReadyWait = TimeSpan.FromSeconds(30);
            var script = http.GetAsync(address);
            var other = await http.GetAsync("../ServerControlInterface/Ping");
            await Task.Delay(500);
            var waited = !script.IsCompleted;
            Volatile.Write(ref ready, true);
            using var sent = await script;
            check("page: its script then waits until Jellyfin is ready (any other request gets Jellyfin's 503 at once), and isn't kept",
                waited && other.StatusCode == HttpStatusCode.ServiceUnavailable && sent.StatusCode == HttpStatusCode.OK && sent.Headers.CacheControl?.ToString() == "no-cache",
                $"waited={waited} other={(int)other.StatusCode} script={(int)sent.StatusCode} {sent.Headers.CacheControl}");
            var (_, after) = await Load(http, string.Empty, opened.Headers.ETag?.ToString());
            check("page: opened after that, it is the usual one", Encoding.UTF8.GetString(after) == usual, null);
        }
        finally
        {
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }

    private static async Task PageChecks(Action<string, bool, string?> check, WebApplication app, string baseUrl)
    {
        var maintenance = app.Services.GetRequiredService<MaintenanceService>();
        var edited = Edited(maintenance);
        using var http = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }) { BaseAddress = new Uri(baseUrl + "/web/") };
        var etag = await CodingChecks(check, http, edited);
        await NoneMatchChecks(check, http, edited, etag);
        await MaintenanceOuterAndNameChecks(check, http, maintenance, edited, etag);
        await PassThroughChecks(check, http);
    }

    // Brotli, gzip or plain as the device asks, each with the edited page, one ETag and Vary; no ranges, and Vary read as
    // tokens. The page's ETag, for the checks after.
    private static async Task<string> CodingChecks(Action<string, bool, string?> check, HttpClient http, string edited)
    {
        var br = await Load(http, "gzip, deflate, br, zstd");
        var etag = Tag(br.Resp);
        check("page: Brotli where the device takes br, the edited page inside, a weak sci- ETag, Vary",
            br.Resp.StatusCode == HttpStatusCode.OK && Coding(br.Resp) == "br" && Unbrotli(br.Raw) == edited && edited.Contains(ScriptInjectionStartupFilter.ScriptPath, StringComparison.Ordinal)
            && br.Resp.Headers.ETag is { IsWeak: true } && etag.StartsWith("W/\"sci-", StringComparison.Ordinal) && Varies(br.Resp) && br.Raw.Length * 3 < Encoding.UTF8.GetByteCount(edited), $"{Coding(br.Resp)} {etag} {br.Raw.Length} of {Encoding.UTF8.GetByteCount(edited)} B");
        var gz = await Load(http, "gzip, deflate");
        check("page: gzipped where the device takes gzip and not br, the same page and ETag",
            gz.Resp.StatusCode == HttpStatusCode.OK && Coding(gz.Resp) == "gzip" && Gunzip(gz.Raw) == edited && Tag(gz.Resp) == etag && Varies(gz.Resp), $"{Coding(gz.Resp)} {Tag(gz.Resp)}");
        var plain = await Load(http, string.Empty);
        check("page: plain where the device says nothing, the same page and ETag, its length",
            plain.Resp.StatusCode == HttpStatusCode.OK && Coding(plain.Resp) == string.Empty && Encoding.UTF8.GetString(plain.Raw) == edited
            && plain.Resp.Content.Headers.ContentLength == plain.Raw.Length && Tag(plain.Resp) == etag && Varies(plain.Resp), $"{Coding(plain.Resp)} {Tag(plain.Resp)}");
        // A part of the unedited file would be no part of the edited page: a Range request gets the whole of it, and the page
        // offers no ranges (static files' Accept-Ranges was the unedited file's).
        var ranged = await Load(http, string.Empty, null, ("Range", "bytes=0-99"));
        check("page: a Range request gets the whole edited page (200, no Content-Range), and the page offers no ranges",
            ranged.Resp.StatusCode == HttpStatusCode.OK && Encoding.UTF8.GetString(ranged.Raw) == edited && ranged.Resp.Content.Headers.ContentRange is null
            && Tag(ranged.Resp) == etag && !ranged.Resp.Headers.AcceptRanges.Any() && !plain.Resp.Headers.AcceptRanges.Any(),
            $"{ranged.Resp.StatusCode} {ranged.Raw.Length} B {ranged.Resp.Content.Headers.ContentRange}, Accept-Ranges: {string.Join(",", plain.Resp.Headers.AcceptRanges)}");
        // The edited page has no Last-Modified, so If-Unmodified-Since is ignored (RFC 9110 13.1.4), not checked
        // against the unedited file's date (static files would answer 412: the file was written after it).
        var unmodified = await Load(http, string.Empty, null, ("If-Unmodified-Since", DateTime.UtcNow.AddDays(-1).ToString("R")));
        check("page: If-Unmodified-Since a day ago gets the whole edited page (200), not the unedited file's 412",
            unmodified.Resp.StatusCode == HttpStatusCode.OK && Encoding.UTF8.GetString(unmodified.Raw) == edited && Tag(unmodified.Resp) == etag, unmodified.Resp.StatusCode.ToString());
        // Vary read as tokens: a header from outside the edit whose name only holds the text isn't Accept-Encoding. A plain
        // request, which Jellyfin's compression leaves alone (it adds Vary only where the device takes a coding).
        var hinted = (await Load(http, string.Empty, null, ("X-Vary-Hint", "1"))).Resp;
        check("page: Vary gets Accept-Encoding as a token of its own, beside a header whose name only holds the text",
            hinted.StatusCode == HttpStatusCode.OK && Varies(hinted) && hinted.Headers.Vary.Contains("X-Accept-Encoding-Hint"), string.Join(",", hinted.Headers.Vary));
        return etag;
    }

    // A reload with the page's ETag gets a 304; If-None-Match read as a list, weakly, and "*"; another ETag, the page.
    private static async Task NoneMatchChecks(Action<string, bool, string?> check, HttpClient http, string edited, string etag)
    {
        var reload = await Load(http, "gzip, deflate, br, zstd", etag);
        check("page: a reload with the page's ETag gets a 304: no body, the ETag, Vary, Jellyfin's Cache-Control",
            reload.Resp.StatusCode == HttpStatusCode.NotModified && reload.Raw.Length == 0 && Tag(reload.Resp) == etag && Varies(reload.Resp)
            && reload.Resp.Headers.CacheControl?.NoCache == true, $"{reload.Resp.StatusCode} {reload.Raw.Length} B {reload.Resp.Headers.CacheControl}");
        var listed = await Load(http, "br", "\"older\", " + etag);
        var strong = await Load(http, "br", etag.Substring(2));
        var any = await Load(http, string.Empty, "*");
        check("page: If-None-Match read as a list, weakly (the tag without W/ matches too), and \"*\"",
            new[] { listed, strong, any }.All(p => p.Resp.StatusCode == HttpStatusCode.NotModified && p.Raw.Length == 0), $"{listed.Resp.StatusCode} {strong.Resp.StatusCode} {any.Resp.StatusCode}");
        var other = await Load(http, "br", "\"sci-0000000000000000\", W/\"x\"");
        check("page: another ETag: the page in full", other.Resp.StatusCode == HttpStatusCode.OK && Unbrotli(other.Raw) == edited && Tag(other.Resp) == etag, other.Resp.StatusCode.ToString());
    }

    // The page as maintenance mode changes it, inside a plugin that took what the device asked for off, and by name.
    private static async Task MaintenanceOuterAndNameChecks(Action<string, bool, string?> check, HttpClient http, MaintenanceService maintenance, string edited, string etag)
    {
        // Maintenance mode changes the page (the script's address says so): its ETag changes, and back.
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
        var during = await Load(http, "br", etag);
        check("page: maintenance mode on changes the page and its ETag; the old ETag gets the page in full",
            during.Resp.StatusCode == HttpStatusCode.OK && Unbrotli(during.Raw) == Edited(maintenance) && Edited(maintenance).Contains($"&s={TwoCopies.ServerId}&m=1\"", StringComparison.Ordinal) && Tag(during.Resp) != etag,
            $"{during.Resp.StatusCode} {Tag(during.Resp)}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        var after = await Load(http, "br", etag);
        check("page: ...and off: the first ETag answers 304 again", after.Resp.StatusCode == HttpStatusCode.NotModified, after.Resp.StatusCode.ToString());

        var wrapped = await Load(http, "gzip, deflate, br", etag, ("X-Outer", "1"));
        check("page: inside a plugin that took Accept-Encoding and If-None-Match off: plain, in full, with the ETag (the outermost one decides what the device gets)",
            wrapped.Resp.StatusCode == HttpStatusCode.OK && Coding(wrapped.Resp) == string.Empty && Encoding.UTF8.GetString(wrapped.Raw) == edited && Tag(wrapped.Resp) == etag,
            $"{wrapped.Resp.StatusCode} {Coding(wrapped.Resp)} {Tag(wrapped.Resp)}");

        var asset = await http.GetAsync("index.html?x");
        check("page: index.html by name is the same page", Encoding.UTF8.GetString(await asset.Content.ReadAsByteArrayAsync()) == edited, null);
    }

    // Jellyfin answering the page with something else than its plain HTML: it goes out as it was, unedited.
    private static async Task PassThroughChecks(Action<string, bool, string?> check, HttpClient http)
    {
        var missing = await Load(http, string.Empty, null, ("X-Answer", "404"));
        var words = await Load(http, string.Empty, null, ("X-Answer", "text"));
        string Body((HttpResponseMessage Resp, byte[] Raw) r) => $"{r.Resp.StatusCode} {Tag(r.Resp)} {Encoding.UTF8.GetString(r.Raw)}";
        check("page: an answer that isn't the plain page passes through as it was: a 404 with its body, a text page, neither with the page's ETag",
            Body(missing) == "NotFound  missing" && Body(words) == "OK  plain words", Body(missing) + " / " + Body(words));
    }

    // The page (/web/, the client's base address) asking for the given codings, with If-None-Match and the other headers
    // given; the response and its body as it came.
    private static async Task<(HttpResponseMessage Resp, byte[] Raw)> Load(HttpClient http, string acceptEncoding, string? ifNoneMatch = null, params (string Name, string Value)[] more)
    {
        var req = new HttpRequestMessage(); // a GET of the client's base address
        if (acceptEncoding.Length > 0)
        {
            req.Headers.TryAddWithoutValidation("Accept-Encoding", acceptEncoding);
        }

        if (ifNoneMatch is not null)
        {
            req.Headers.TryAddWithoutValidation("If-None-Match", ifNoneMatch);
        }

        foreach (var (name, value) in more)
        {
            req.Headers.TryAddWithoutValidation(name, value);
        }

        var resp = await http.SendAsync(req);
        return (resp, await resp.Content.ReadAsByteArrayAsync());
    }

    // The page as the plugin edits it, with maintenance mode as it is now.
    private static string Edited(MaintenanceService maintenance, bool starting = false) =>
        ScriptInjectionStartupFilter.Inject(Page, starting ? null : typeof(Plugin).Assembly.GetName().Version!.ToString(), Plugin.Config, maintenance.IsOn, TwoCopies.ServerId);

    private static string Coding(HttpResponseMessage r) => string.Join(",", r.Content.Headers.ContentEncoding);

    private static string Tag(HttpResponseMessage r) => r.Headers.ETag?.ToString() ?? string.Empty;

    private static bool Varies(HttpResponseMessage r) => r.Headers.Vary.Contains("Accept-Encoding", StringComparer.OrdinalIgnoreCase);

    // Outside the plugin, on a request marked X-Vary-Hint: a Vary of a header whose name holds "Accept-Encoding".
    // Inside the plugin's filters: a request marked X-Answer is answered here, as Jellyfin answers something other than its
    // plain page (a 404, a text file).
    private static Around AnswersInside() => new(async (context, rest) =>
    {
        switch (context.Request.Headers["X-Answer"].ToString())
        {
            case "404":
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                context.Response.ContentType = "text/html";
                await context.Response.WriteAsync("missing");
                break;
            case "text":
                context.Response.ContentType = "text/plain";
                await context.Response.WriteAsync("plain words");
                break;
            default:
                await rest(context);
                break;
        }
    });

    private static Around VariesOnAHint() => new((context, rest) =>
    {
        if (context.Request.Headers.ContainsKey("X-Vary-Hint"))
        {
            context.Response.Headers.Vary = "X-Accept-Encoding-Hint";
        }

        return rest(context);
    });

    internal static string Unbrotli(byte[] b) => new StreamReader(new BrotliStream(new MemoryStream(b), CompressionMode.Decompress)).ReadToEnd();

    internal static string Gunzip(byte[] b) => new StreamReader(new GZipStream(new MemoryStream(b), CompressionMode.Decompress)).ReadToEnd();
}

// Stands for a plugin wrapping index.html the same way outside this one (DogEar, Home Load Probe): on a request marked
// X-Outer it takes off what the device asked for, so this plugin sees none of it.
sealed class StripsLikeAnOuterPlugin : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(async (context, inner) =>
        {
            if (context.Request.Headers.ContainsKey("X-Outer"))
            {
                context.Request.Headers.Remove("Accept-Encoding");
                context.Request.Headers.Remove("If-None-Match");
                context.Request.Headers.Remove("If-Modified-Since");
            }

            await inner();
        });
        next(app);
    };
}
