// ---------------- Playback through a restart (Restart/PlaybackThroughRestart.cs)
// The plugin in a real Kestrel, as Jellyfin registers it, with the server's own answers faked by one middleware inside
// it: a file sent as it is (it takes a range, and goes on for as long as it is read), a conversion sent as one file (it
// takes none), and, while Jellyfin starts, its 503. The host's own wait is cut from 30 s to 6 s, for the test to show it.
using System.Diagnostics;
using System.Net;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using MediaBrowser.Common.Net;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

static class Playback
{
    private const string Item = "90e99a49212fb89643d3911610cce4a1";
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
        (string Method, string Path, PlaybackRequest Kind)[] requests =
        [
            ("GET", $"/Videos/{Item}/stream.mp4", PlaybackRequest.Stream),
            ("GET", $"/jellyfin/videos/{Item}/hls1/main/7.mp4", PlaybackRequest.Stream),
            ("HEAD", $"/Audio/{Item}/universal", PlaybackRequest.Stream),
            ("GET", $"/jellyfin/Items/{Item}/Download", PlaybackRequest.Download),
            ("GET", $"/Items/{Item}/File", PlaybackRequest.Download),
            ("POST", $"/Items/{Item}/PlaybackInfo", PlaybackRequest.Info),
            ("POST", "/Videos/MergeVersions", PlaybackRequest.None),
            ("DELETE", $"/Videos/{Item}/AlternateSources", PlaybackRequest.None),
            ("GET", "/Items", PlaybackRequest.None),
            ("GET", $"/Items/{Item}/Images/Primary", PlaybackRequest.None),
            ("GET", "/ServerControlInterface/Ping", PlaybackRequest.None),
            ("GET", "/web/index.html", PlaybackRequest.None),
        ];
        var wrong = requests.Where(r =>
        {
            var request = new DefaultHttpContext().Request;
            (request.Method, request.Path) = (r.Method, r.Path);
            return PlaybackRequests.Of(request, "/jellyfin") != r.Kind;
        }).Select(r => $"{r.Method} {r.Path}").ToList();
        check("playback: a player's requests and downloads are told from the others, with and without a Base URL", wrong.Count == 0, string.Join(", ", wrong));
    }

    private static async Task StopChecks(Action<string, bool, string?> check, string root)
    {
        // Files alone: the stop doesn't wait for them, whatever player or download reads them.
        var server = await StartAsync(root, () => true);
        using var http = new HttpClient();
        await using var film = await Open(http, server.Url + $"/Videos/{Item}/stream.mp4");
        await using var download = await Open(http, server.Url + $"/Items/{Item}/Download");
        var late = Open(http, server.Url + $"/Audio/{Item}/stream.mp3?late"); // its answer begins once the server stops
        await TwoCopies.Until(() => server.Late);
        var stopped = await StopAsync(server.App);
        var ends = await Task.WhenAll(Rest(film), Rest(download), Rest(await late));
        check("playback: files being sent, one begun after the stop, don't hold it up, and their players see the connection go",
            stopped < TimeSpan.FromSeconds(3) && ends.All(e => e is null), $"{stopped.TotalSeconds:0.0} s, {string.Join(",", ends)}");

        // What can't be asked for again is sent to its end, within the host's wait: a conversion, and any other answer.
        server = await StartAsync(root, () => true);
        await using var conversion = await Open(http, server.Url + $"/Videos/{Item}/stream.mp4?convert");
        await using var other = await Open(http, server.Url + "/Else");
        stopped = await StopAsync(server.App);
        ends = await Task.WhenAll(Rest(conversion), Rest(other));
        check("playback: a conversion sent as one file, and an answer that isn't playback's, are sent to their end as Jellyfin stops",
            ends.All(e => e == Finite) && stopped < HostWait, $"{stopped.TotalSeconds:0.0} s, {string.Join(",", ends)}");
    }

    private static async Task StartChecks(Action<string, bool, string?> check, string root)
    {
        var ready = false;
        var server = await StartAsync(root, () => Volatile.Read(ref ready));
        using var http = new HttpClient();
        var stream = http.GetAsync(server.Url + $"/Videos/{Item}/stream.mp4?convert");
        var book = http.GetAsync(server.Url + $"/Items/{Item}/Download?convert"); // how jellyfin-web opens an e-book
        var info = http.PostAsync(server.Url + $"/Items/{Item}/PlaybackInfo", null);
        var other = await http.GetAsync(server.Url + "/Else");
        await Task.Delay(500);
        var waited = !stream.IsCompleted && !book.IsCompleted && !info.IsCompleted;
        Volatile.Write(ref ready, true);
        var answers = await Task.WhenAll(stream, book, info);
        check("playback: while Jellyfin starts, a player's requests wait and are then answered; any other gets its 503 at once",
            waited && other.StatusCode == HttpStatusCode.ServiceUnavailable && answers.All(a => a.StatusCode == HttpStatusCode.OK),
            $"waited={waited} other={(int)other.StatusCode} {string.Join(",", answers.Select(a => (int)a.StatusCode))}");
        await server.App.StopAsync();
        await server.App.DisposeAsync();

        // One that never gets ready: the wait ends, and Jellyfin answers. A stop meanwhile ends it at once.
        server = await StartAsync(root, () => false);
        var playback = server.App.Services.GetRequiredService<PlaybackThroughRestart>();
        playback.ReadyWait = TimeSpan.FromMilliseconds(300);
        var refused = await http.GetAsync(server.Url + $"/Videos/{Item}/stream.mp4");
        playback.ReadyWait = TimeSpan.FromSeconds(30);
        var held = http.GetAsync(server.Url + $"/Videos/{Item}/stream.mp4");
        await Task.Delay(300);
        var stillHeld = !held.IsCompleted;
        var stopped = await StopAsync(server.App);
        check("playback: a player's request waits for so long at most, and a stop isn't held up by one waiting",
            refused.StatusCode == HttpStatusCode.ServiceUnavailable && stillHeld && stopped < TimeSpan.FromSeconds(3),
            $"{(int)refused.StatusCode} held={stillHeld} {stopped.TotalSeconds:0.0} s");
        await held.ContinueWith(_ => { }, TaskScheduler.Default);
    }

    // How many bytes an answer with an end has, sent over two seconds.
    private const long Finite = 20 * 1000;

    private sealed class Server
    {
        public required WebApplication App { get; init; }

        public required string Url { get; init; }

        public bool Late { get; set; } // the late request has come in
    }

    private static async Task<Server> StartAsync(string root, Func<bool> ready)
    {
        var host = Fake<IServerApplicationHost>.Of((m, _) => m.Name switch
        {
            "get_ApplicationVersion" => new Version(12, 4, 0),
            "get_CoreStartupHasCompleted" => ready(),
            _ => null
        });
        var network = Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? new NetworkConfiguration() : null);
        var web = Directory.CreateDirectory(Path.Combine(root, "web")).FullName;
        Server? server = null;
        var (app, url) = await TwoCopies.Host(web, TwoCopies.PathsIn(root), Fake<IPluginManager>.Of((_, _) => null), [typeof(Plugin).Assembly],
            services => services.AddSingleton(host).AddSingleton(network).Configure<HostOptions>(o => o.ShutdownTimeout = HostWait),
            services => services.AddSingleton<IStartupFilter>(new Around(async (context, _) => await Answer(context, ready, () => server!.Late = true))));
        return server = new Server { App = app, Url = url };
    }

    private static async Task Answer(HttpContext context, Func<bool> ready, Action late)
    {
        if (!ready())
        {
            context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
            return;
        }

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
            late();
            var stopping = context.RequestServices.GetRequiredService<IHostApplicationLifetime>().ApplicationStopping;
            await Task.Delay(Timeout.Infinite, stopping).ContinueWith(_ => { }, TaskScheduler.Default);
            await Task.Delay(400);
        }

        if (HttpMethods.IsPost(context.Request.Method))
        {
            return;
        }

        context.Response.Headers.AcceptRanges = "bytes";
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
