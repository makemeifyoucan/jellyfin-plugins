// ---------------- Playback through a restart (Restart/PlaybackThroughRestart.cs, Restart/WaitForStart.cs)
// The plugin in a real Kestrel, as Jellyfin registers it, with the server's own answers faked by one middleware inside
// it: a file sent as it is (it takes a range, and goes on for as long as it is read), a conversion sent as one file (it
// takes none). While Jellyfin starts, Host answers its 503. The host's own wait is cut from 30 s to 6 s, for the test to show it.
using System.Diagnostics;
using System.Net;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using Jellyfin.Plugin.ServerControlInterface.Web;
using MediaBrowser.Common.Plugins;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

static class Playback
{
    internal const string Item = "90e99a49212fb89643d3911610cce4a1";
    private static readonly TimeSpan HostWait = TimeSpan.FromSeconds(6);

    public static async Task Run(Action<string, bool, string?> check)
    {
        var root = Directory.CreateTempSubdirectory("sci-playback-").FullName;
        try
        {
            RequestChecks(check);
            await StopChecks(check, root);
            await StartChecks(check, root);
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    private static void RequestChecks(Action<string, bool, string?> check)
    {
        (string Method, string Path, bool Playback)[] requests =
        [
            ("GET", $"/Videos/{Item}/stream.mp4", true),
            ("GET", $"/jellyfin/videos/{Item}/hls1/main/7.mp4", true),
            ("HEAD", $"/Audio/{Item}/universal", true),
            ("GET", $"/jellyfin/Items/{Item}/Download", true),
            ("GET", $"/Items/{Item}/File", true),
            ("POST", $"/Items/{Item}/PlaybackInfo", true),
            ("POST", $"/Items/{Item}/PlaybackInfo/", true),
            ("POST", "/Videos/MergeVersions", false),
            ("DELETE", $"/Videos/{Item}/AlternateSources", false),
            ("GET", "/Items", false),
            ("GET", $"/Items/{Item}/Images/Primary", false),
            ("GET", "/ServerControlInterface/Ping", false),
            ("GET", "/web/index.html", false),
        ];
        var wrong = requests.Where(r =>
        {
            var request = new DefaultHttpContext().Request;
            (request.Method, request.Path) = (r.Method, r.Path);
            return PlaybackRequests.Has(request, "/jellyfin") != r.Playback;
        }).Select(r => $"{r.Method} {r.Path}").ToList();
        check("playback: a player's requests and downloads are told from the others, with and without a Base URL", wrong.Count == 0, string.Join(", ", wrong));
    }

    private static async Task StopChecks(Action<string, bool, string?> check, string root)
    {
        // Files alone: the stop doesn't wait for them, whatever player or download reads them.
        var late = false;
        var (app, url) = await StartAsync(root, () => true, () => Volatile.Write(ref late, true));
        using var http = new HttpClient();
        await using var film = await Open(http, url + $"/Videos/{Item}/stream.mp4");
        await using var download = await Open(http, url + $"/Items/{Item}/Download");
        var begunLate = Open(http, url + $"/Audio/{Item}/stream.mp3?late"); // its answer begins once the server stops
        await TwoCopies.Until(() => Volatile.Read(ref late));
        var stopped = await StopAsync(app);
        var ends = await Task.WhenAll(Rest(film), Rest(download), Rest(await begunLate));
        check("playback: files being sent, one begun after the stop, don't hold it up, and their players see the connection go",
            stopped < TimeSpan.FromSeconds(3) && ends.All(e => e is null), $"{stopped.TotalSeconds:0.0} s, {string.Join(",", ends)}");

        // What can't be asked for again is sent to its end, within the host's wait: a conversion, and any other answer.
        (app, url) = await StartAsync(root, () => true);
        await using var conversion = await Open(http, url + $"/Videos/{Item}/stream.mp4?convert");
        await using var other = await Open(http, url + "/Else");
        stopped = await StopAsync(app);
        ends = await Task.WhenAll(Rest(conversion), Rest(other));
        check("playback: a conversion sent as one file, and an answer that isn't playback's, are sent to their end as Jellyfin stops",
            ends.All(e => e == Finite) && stopped < HostWait, $"{stopped.TotalSeconds:0.0} s, {string.Join(",", ends)}");

        // A file beside an answer that holds the stop up, a player's or any other: it is sent for as long. Ended at once,
        // its player would have to do without the server for the whole wait.
        foreach (var (what, path) in new[] { ("a conversion", $"/Videos/{Item}/stream.mp4?convert"), ("a request that isn't playback's", "/Else") })
        {
            (app, url) = await StartAsync(root, () => true);
            await using var beside = await Open(http, url + $"/Videos/{Item}/stream.mp4");
            await using var held = await Open(http, url + path);
            var watch = Stopwatch.StartNew();
            var fileEnds = Rest(beside).ContinueWith(_ => watch.Elapsed, TaskScheduler.Default);
            stopped = await StopAsync(app);
            var fileEnd = await fileEnds;
            check($"playback: a file is sent on while {what} holds the stop up, and ended with it",
                fileEnd > TimeSpan.FromMilliseconds(600) && stopped < TimeSpan.FromSeconds(3) && await Rest(held) == Finite, $"{fileEnd.TotalSeconds:0.0} s of {stopped.TotalSeconds:0.0} s");
        }

        // An answer without a body begins once its request is over: the next one on its connection has its context.
        (app, url) = await StartAsync(root, () => true);
        (await http.SendAsync(new HttpRequestMessage(HttpMethod.Head, url + $"/Videos/{Item}/stream.mp4"))).Dispose();
        await using var next = await Open(http, url + $"/Videos/{Item}/stream.mp4?convert");
        await StopAsync(app);
        var end = await Rest(next);
        check("playback: a file asked about without its body leaves nothing to end later", end == Finite, end?.ToString());
    }

    private static async Task StartChecks(Action<string, bool, string?> check, string root)
    {
        var ready = false;
        var (app, url) = await StartAsync(root, () => Volatile.Read(ref ready));
        using var http = new HttpClient();
        var stream = http.GetAsync(url + $"/Videos/{Item}/stream.mp4", HttpCompletionOption.ResponseHeadersRead);
        var book = http.GetAsync(url + $"/Items/{Item}/Download", HttpCompletionOption.ResponseHeadersRead); // how jellyfin-web opens an e-book
        var info = http.PostAsync(url + $"/Items/{Item}/PlaybackInfo", null);
        var other = await http.GetAsync(url + "/Else");
        await Task.Delay(500);
        var waited = !stream.IsCompleted && !book.IsCompleted && !info.IsCompleted;
        Volatile.Write(ref ready, true);
        var answers = await Task.WhenAll(stream, book, info);
        check("playback: while Jellyfin starts, a player's requests wait and are then answered; any other gets its 503 at once",
            waited && other.StatusCode == HttpStatusCode.ServiceUnavailable && answers.All(a => a.StatusCode == HttpStatusCode.OK),
            $"waited={waited} other={(int)other.StatusCode} {string.Join(",", answers.Select(a => (int)a.StatusCode))}");
        await StopAsync(app);

        // One that never gets ready: the wait ends, and Jellyfin answers. A stop meanwhile ends it at once.
        (app, url) = await StartAsync(root, () => false);
        var wait = app.Services.GetServices<IStartupFilter>().OfType<WaitForStart>().Single();
        wait.ReadyWait = TimeSpan.FromMilliseconds(300);
        var refused = await http.GetAsync(url + $"/Videos/{Item}/stream.mp4");
        wait.ReadyWait = TimeSpan.FromSeconds(30);
        var held = http.GetAsync(url + $"/Videos/{Item}/stream.mp4");
        await Task.Delay(300);
        var stillHeld = !held.IsCompleted;
        var stopped = await StopAsync(app);
        check("playback: a player's request waits for so long at most, and a stop isn't held up by one waiting",
            refused.StatusCode == HttpStatusCode.ServiceUnavailable && stillHeld && stopped < TimeSpan.FromSeconds(3),
            $"{(int)refused.StatusCode} held={stillHeld} {stopped.TotalSeconds:0.0} s");
        await held.ContinueWith(_ => { }, TaskScheduler.Default);

        // A device that goes while its request waits: nobody is left to answer. Jellyfin's 503 would be written to a
        // connection that has gone, which fails, and Jellyfin logs that as an error (12.4's ExceptionMiddleware.cs:77).
        List<string> logged = [];
        (app, url) = await StartAsync(root, () => false, around: new Around(async (context, rest) =>
        {
            try
            {
                await rest(context);
                lock (logged) { logged.Add("over"); }
            }
            catch (Exception ex)
            {
                lock (logged) { logged.Add(ex.GetType().Name); }
            }
        }));
        foreach (var path in new[] { $"/Videos/{Item}/stream.mp4", "/" + ScriptInjectionStartupFilter.ScriptPath })
        {
            using var gone = new CancellationTokenSource(TimeSpan.FromMilliseconds(300));
            await http.GetAsync(url + path, gone.Token).ContinueWith(_ => { }, TaskScheduler.Default);
        }

        await TwoCopies.Until(() => { lock (logged) { return logged.Count == 2; } });
        check("playback: a request whose device goes while it waits, a player's or the script's, ends without an error", logged is ["over", "over"], string.Join(", ", logged));
        await StopAsync(app);
    }

    // How many bytes an answer with an end has, sent over a second.
    private const long Finite = 10 * 1000;

    private static Task<(WebApplication App, string Url)> StartAsync(string root, Func<bool> ready, Action? late = null, IStartupFilter? around = null) =>
        TwoCopies.Host(Directory.CreateDirectory(Path.Combine(root, "web")).FullName, TwoCopies.PathsIn(root), Fake<IPluginManager>.Of((_, _) => null), [typeof(Plugin).Assembly],
            services =>
            {
                services.Configure<HostOptions>(o => o.ShutdownTimeout = HostWait);
                if (around is not null)
                {
                    services.AddSingleton(around);
                }
            },
            services => services.AddSingleton<IStartupFilter>(new Around(async (context, _) => await Answer(context, late))), ready);

    private static async Task Answer(HttpContext context, Action? late)
    {
        var query = context.Request.QueryString.Value ?? string.Empty;
        var part = new byte[1000];
        if (context.Request.Path == "/Else" || query.Contains("convert", StringComparison.Ordinal))
        {
            // A file too, in the answer that isn't playback's: it is let be for its address.
            context.Response.Headers.AcceptRanges = context.Request.Path == "/Else" ? "bytes" : "none";
            for (var sent = 0; sent < Finite; sent += part.Length)
            {
                await context.Response.Body.WriteAsync(part);
                await context.Response.Body.FlushAsync();
                await Task.Delay(100);
            }

            return;
        }

        if (query.Contains("late", StringComparison.Ordinal))
        {
            late?.Invoke();
            var stopping = context.RequestServices.GetRequiredService<IHostApplicationLifetime>().ApplicationStopping;
            await Task.Delay(Timeout.Infinite, stopping).ContinueWith(_ => { }, TaskScheduler.Default);
            await Task.Delay(400);
        }

        if (HttpMethods.IsPost(context.Request.Method))
        {
            return;
        }

        context.Response.Headers.AcceptRanges = "bytes";
        if (HttpMethods.IsHead(context.Request.Method))
        {
            return;
        }

        try
        {
            while (true)
            {
                await context.Response.Body.WriteAsync(part, context.RequestAborted);
                await context.Response.Body.FlushAsync(context.RequestAborted);
                await Task.Delay(50, context.RequestAborted);
            }
        }
        catch (OperationCanceledException)
        {
            // Its player has gone, or the plugin ended it.
        }
    }

    // An answer that has begun, its body still to be read; null when its connection goes before that.
    private static async Task<Stream?> Open(HttpClient http, string url)
    {
        try
        {
            var answer = await http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead);
            return await answer.Content.ReadAsStreamAsync();
        }
        catch (HttpRequestException)
        {
            return null;
        }
    }

    // How much is left of an answer, or null when its connection goes before its end.
    private static async Task<long?> Rest(Stream? stream)
    {
        if (stream is null)
        {
            return null;
        }

        var to = new MemoryStream();
        try
        {
            await stream.CopyToAsync(to);
            return to.Length;
        }
        catch (Exception ex) when (ex is IOException or HttpRequestException)
        {
            return null;
        }
    }

    private static async Task<TimeSpan> StopAsync(WebApplication app)
    {
        var watch = Stopwatch.StartNew();
        await app.StopAsync();
        var took = watch.Elapsed;
        await app.DisposeAsync();
        return took;
    }
}
