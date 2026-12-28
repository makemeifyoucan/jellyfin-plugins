// ---------------- A page opened while Jellyfin starts (dogear-bug-page-opened-during-start)
// Every startup filter the plugin registers, as Jellyfin runs them, around a last step that answers as Jellyfin 12.4 does:
// 503 until its start-up is done.
using System.Diagnostics;
using System.IO.Compression;
using Jellyfin.Plugin.DogEar;
using Jellyfin.Plugin.DogEar.Web;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.Internal;
using Microsoft.Extensions.Logging.Abstractions;

static class StartUpTests
{
    public static async Task Run(Action<string, bool, string?> check)
    {
        string[] files = ["/Audiobooks/Client/player.js", "/jellyfin/audiobooks/client/audiobooks.js"];
        var server = new Server();
        var held = files.Select(path => server.Get(path)).ToList();
        (string Method, string Path)[] others = [("GET", "/Audiobooks/Client/Config"), ("GET", "/Audiobooks/Client/other.css"), ("GET", "/Audiobooks/Books"), ("GET", "/System/Info/Public"), ("GET", "/web/main.js"), ("POST", files[0])];
        var refused = others.Select(o => server.Get(o.Path, o.Method)).ToList();
        check("start-up: any request but one for DogEar's files gets Jellyfin's own answer at once", refused.All(r => r.IsCompletedSuccessfully && r.Result == 503), Say(refused));
        foreach (var (path, holds) in new[] { ("/Audiobooks/Client/audiobooks.css", ".abp-"), ("/jellyfin/audiobooks/client/jellyfin-fallback.css", ".emby-") })
        {
            var (styles, body) = (server.Context(path), new MemoryStream());
            (styles.Request.Headers.AcceptEncoding, styles.Response.Body) = ("gzip", body);
            var answered = server.Run(styles);
            var text = answered.IsCompletedSuccessfully && styles.Response.Headers.ContentEncoding == "gzip" ? Unzipped(body) : string.Empty;
            check("start-up: DogEar's styles are sent at once, as they always are (a page shows nothing while it waits for them) " + path,
                answered.IsCompletedSuccessfully && styles.Response.StatusCode == 200 && text.Contains(holds, StringComparison.Ordinal)
                && styles.Response.ContentType == "text/css; charset=utf-8" && styles.Response.ContentLength == body.Length && styles.Response.Headers.CacheControl.Count == 1,
                $"{answered.Status} {styles.Response.StatusCode} {styles.Response.ContentType} {styles.Response.Headers.ContentEncoding} {text.Length}");
        }

        await Task.Delay(300);
        check("start-up: DogEar's scripts wait while Jellyfin starts, under a base URL too", held.All(r => !r.IsCompleted), Say(held));
        server.Ready = true;
        await Settle(Task.WhenAll(held));
        check("start-up: they are sent once it is ready", held.All(r => r.IsCompletedSuccessfully && r.Result == 200), Say(held));
        var after = server.Get(files[0]);
        check("start-up: nothing waits after that", after.IsCompletedSuccessfully && after.Result == 200, Say([after]));

        // A start that never ends.
        server = new Server();
        server.Filter.ReadyWait = TimeSpan.FromMilliseconds(300);
        var watch = Stopwatch.StartNew();
        var limited = server.Get(files[0]);
        await Settle(limited);
        check("start-up: a file waits for so long at most, then gets Jellyfin's own answer",
            limited.IsCompletedSuccessfully && limited.Result == 503 && watch.ElapsedMilliseconds >= 250, $"{Say([limited])} {watch.ElapsedMilliseconds} ms");
        server.Filter.ReadyWait = TimeSpan.FromSeconds(30);
        using var gone = new CancellationTokenSource();
        var left = server.Get(files[0], gone: gone.Token);
        var stopped = server.Get(files[1]);
        gone.Cancel();
        await Settle(left);
        check("start-up: the wait ends when the device has gone, for that device alone", left.IsCompleted && !stopped.IsCompleted, Say([left, stopped]));
        server.Lifetime.StopApplication();
        await Settle(stopped);
        check("start-up: and when Jellyfin stops", stopped.IsCompleted, Say([stopped]));
    }

    // Ended, or given up on: a wait that never ends fails its check.
    private static Task Settle(Task request) => Task.WhenAny(request, Task.Delay(10_000));

    private static string Unzipped(MemoryStream body)
    {
        body.Position = 0;
        using var reader = new StreamReader(new GZipStream(body, CompressionMode.Decompress, leaveOpen: true));
        return reader.ReadToEnd();
    }

    private static string Say(IEnumerable<Task<int>> requests) => string.Join(" ", requests.Select(r => r.IsCompletedSuccessfully ? r.Result.ToString() : r.Status.ToString()));

    private sealed class Server
    {
        private readonly RequestDelegate _run;
        private volatile bool _ready;

        public Server()
        {
            var host = Fake<IServerApplicationHost>.Create((m, a) => m.Name == "get_CoreStartupHasCompleted" ? _ready : Fakes.Nothing(m, a));
            var services = new ServiceCollection().AddLogging().AddSingleton(host).AddSingleton<IHostApplicationLifetime>(Lifetime);
            new PluginServiceRegistrator().RegisterServices(services, host);
            var filters = services.BuildServiceProvider().GetServices<IStartupFilter>().ToList();
            Filter = filters.OfType<ClientFilesAtStart>().Single();
            Action<IApplicationBuilder> build = app => app.Run(context =>
            {
                context.Response.StatusCode = _ready ? 200 : 503;
                return Task.CompletedTask;
            });
            foreach (var filter in Enumerable.Reverse(filters))
            {
                build = filter.Configure(build);
            }

            var app = new ApplicationBuilder(new ServiceCollection().BuildServiceProvider());
            build(app);
            _run = app.Build();
        }

        public bool Ready { set => _ready = value; }

        public ClientFilesAtStart Filter { get; }

        public ApplicationLifetime Lifetime { get; } = new(NullLogger<ApplicationLifetime>.Instance);

        // The answer's status.
        public async Task<int> Get(string path, string method = "GET", CancellationToken gone = default)
        {
            var context = Context(path, method, gone);
            await _run(context);
            return context.Response.StatusCode;
        }

        public Task Run(HttpContext context) => _run(context);

        public HttpContext Context(string path, string method = "GET", CancellationToken gone = default)
        {
            var context = new DefaultHttpContext { RequestAborted = gone };
            (context.Request.Method, context.Request.Path) = (method, path);
            return context;
        }
    }
}
