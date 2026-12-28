// ---------------- A page opened while Jellyfin starts (wcf-bug-page-opened-during-start)
// Every startup filter the plugin registers, as Jellyfin runs them, around a last step that answers as Jellyfin 12.4 does:
// 503 until its start-up is done. The copy standing aside: Program.cs, among the two copies' tests.
using System.Diagnostics;
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.Internal;
using Microsoft.Extensions.Logging.Abstractions;

static class ScriptAtStartTests
{
    private const string Script = "/WebClientFixes/fixes.js";

    public static async Task Run(Action<string, bool, string?> check)
    {
        var server = new Server();
        var held = new[] { Script, "/jellyfin/webclientfixes/fixes.js" }.Select(path => server.Get(path)).ToArray();
        (string Method, string Path)[] others = [("GET", "/WebClientFixes/Status"), ("POST", "/WebClientFixes/AppliedAll"), ("POST", Script), ("GET", "/Other" + Script + "/more"), ("GET", "/System/Info/Public"), ("GET", "/web/main.js")];
        var refused = others.Select(o => server.Get(o.Path, o.Method)).ToArray();
        check("start-up: any request but one for the script gets Jellyfin's own answer at once", Got(503, refused), Say(refused));
        await Task.Delay(300);
        check("start-up: the script waits while Jellyfin starts, under a base URL too", held.All(r => !r.IsCompleted), Say(held));
        server.Ready = true;
        await Settle(Task.WhenAll(held));
        check("start-up: it is sent once Jellyfin is ready", Got(200, held), Say(held));
        var after = server.Get(Script);
        check("start-up: nothing waits after that", Got(200, after), Say([after]));

        // Its device leaves in the last look before Jellyfin is ready: whoever answers it then still has to know.
        server = new Server();
        using (var leaves = new CancellationTokenSource())
        {
            var last = server.Get(Script, gone: leaves.Token);
            server.Ready = true;
            leaves.Cancel();
            await Settle(last);
            check("start-up: with Jellyfin ready, whoever answers a device that has gone is told so", last.IsCompleted && server.ToldGone, null);
        }

        // A start that never ends.
        server = new Server();
        check("start-up: the script waits 30 s at most", server.Filter.ReadyWait == TimeSpan.FromSeconds(30), server.Filter.ReadyWait.ToString());
        server.Filter.ReadyWait = TimeSpan.FromMilliseconds(300);
        var watch = Stopwatch.StartNew();
        var limited = server.Get(Script);
        await Settle(limited);
        check("start-up: past that, it is sent all the same", Got(200, limited) && server.Sent > 10_000 && watch.ElapsedMilliseconds >= 250, $"{Say([limited])} {watch.ElapsedMilliseconds} ms");
        server.Filter.ReadyWait = TimeSpan.FromSeconds(30);
        using var gone = new CancellationTokenSource();
        var left = server.Get(Script, gone: gone.Token);
        var stopped = server.Get(Script);
        gone.Cancel();
        await Settle(left);
        check("start-up: the wait ends when the device has gone, for that device alone", left.IsCompleted && !stopped.IsCompleted, Say([left, stopped]));
        server.Lifetime.StopApplication();
        await Settle(stopped);
        check("start-up: and when Jellyfin stops", stopped.IsCompleted, Say([stopped]));
    }

    // Ended, or given up on: a wait that never ends fails its check.
    internal static Task Settle(Task request) => Task.WhenAny(request, Task.Delay(10_000));

    internal static bool Got<T>(T status, params Task<T>[] requests) => requests.All(r => r.IsCompletedSuccessfully && Equals(r.Result, status));

    internal static string Say<T>(IEnumerable<Task<T>> requests) => string.Join(" ", requests.Select(r => r.IsCompletedSuccessfully ? $"{r.Result}" : r.Status.ToString()));

    private sealed class Server
    {
        private readonly RequestDelegate _run;
        private volatile bool _ready;

        public Server()
        {
            var host = Fake<IServerApplicationHost>.Of((m, _) => m.Name == "get_CoreStartupHasCompleted" ? _ready : null);
            var services = new ServiceCollection().AddLogging().AddSingleton(host).AddSingleton<IHostApplicationLifetime>(Lifetime);
            new PluginServiceRegistrator().RegisterServices(services, host);
            var provider = services.BuildServiceProvider();
            var filters = provider.GetServices<IStartupFilter>().ToList();
            Filter = filters.OfType<ScriptAtStart>().Single();
            Action<IApplicationBuilder> build = app => app.Run(context =>
            {
                context.Response.StatusCode = _ready ? 200 : 503;
                ToldGone = context.RequestAborted.IsCancellationRequested;
                return Task.CompletedTask;
            });
            foreach (var filter in Enumerable.Reverse(filters))
            {
                build = filter.Configure(build);
            }

            var app = new ApplicationBuilder(provider);
            build(app);
            _run = app.Build();
        }

        public bool Ready { set => _ready = value; }

        // Whether the last answer's stand-in for Jellyfin saw that the device had gone.
        public bool ToldGone { get; private set; }

        // The last answer's size: nothing from the stand-in for Jellyfin.
        public long Sent { get; private set; }

        public ScriptAtStart Filter { get; }

        public ApplicationLifetime Lifetime { get; } = new(NullLogger<ApplicationLifetime>.Instance);

        // The answer's status.
        public async Task<int> Get(string path, string method = "GET", CancellationToken gone = default)
        {
            var context = new DefaultHttpContext { RequestAborted = gone };
            (context.Request.Method, context.Request.Path) = (method, path);
            context.Response.Body = new MemoryStream();
            await _run(context);
            Sent = context.Response.Body.Length;
            return context.Response.StatusCode;
        }
    }
}
