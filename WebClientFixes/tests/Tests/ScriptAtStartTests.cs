// ---------------- A page opened while Jellyfin starts (wcf-bug-page-opened-during-start), and plugin-scripts
// Every startup filter the plugin registers, as Jellyfin runs them, around a last step that answers as Jellyfin 12.4 does:
// 503 until its start-up is done. The copy standing aside: Program.cs, among the two copies' tests.
using System.Diagnostics;
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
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

    public static async Task Run(Action<string, bool, string?> check, Func<string, FixRetirement> retirement, Func<string, FixRetirement> retiredByJellyfin)
    {
        await RunOwn(check);
        await RunOthers(check, retirement, retiredByJellyfin);
    }

    private static async Task RunOwn(Action<string, bool, string?> check)
    {
        var server = new Server();
        var held = new[] { Script, "/jellyfin/webclientfixes/fixes.js" }.Select(path => server.Get(path)).ToList();
        (string Method, string Path)[] others = [("GET", "/WebClientFixes/Status"), ("POST", "/WebClientFixes/AppliedAll"), ("POST", Script), ("GET", "/Other" + Script + "/more"), ("GET", "/System/Info/Public"), ("GET", "/web/main.js")];
        var refused = others.Select(o => server.Get(o.Path, o.Method)).ToList();
        check("start-up: any request but one for the script gets Jellyfin's own answer at once", refused.All(r => r.IsCompletedSuccessfully && r.Result == 503), Say(refused));
        await Task.Delay(300);
        check("start-up: the script waits while Jellyfin starts, under a base URL too", held.All(r => !r.IsCompleted), Say(held));
        server.Ready = true;
        await Settle(Task.WhenAll(held));
        check("start-up: it is sent once Jellyfin is ready", held.All(r => r.IsCompletedSuccessfully && r.Result == 200), Say(held));
        var after = server.Get(Script);
        check("start-up: nothing waits after that", after.IsCompletedSuccessfully && after.Result == 200, Say([after]));

        // A start that never ends.
        server = new Server();
        check("start-up: the script waits 30 s at most", server.Filter.ReadyWait == TimeSpan.FromSeconds(30), server.Filter.ReadyWait.ToString());
        server.Filter.ReadyWait = TimeSpan.FromMilliseconds(300);
        var watch = Stopwatch.StartNew();
        var limited = server.Get(Script);
        await Settle(limited);
        check("start-up: past that, it is sent all the same", limited.IsCompletedSuccessfully && limited.Result == 200 && server.Sent > 10_000 && watch.ElapsedMilliseconds >= 250, $"{Say([limited])} {watch.ElapsedMilliseconds} ms");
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

    // plugin-scripts: JellyEmu's two files, as its script and style are asked for, and others'.
    private static async Task RunOthers(Action<string, bool, string?> check, Func<string, FixRetirement> retirement, Func<string, FixRetirement> retiredByJellyfin)
    {
        const string Other = "/jellyemu/assets/injection/bundle.js";
        retirement(ScriptAtStart.FixId).OnStartup(new Version(12, 4, 0), Plugin.Config);
        Plugin.Config.FixPluginScripts = true;
        foreach (var root in new[] { string.Empty, "/jellyfin" })
        {
            var at = $"base URL \"{root}\"";
            var server = new Server(root);
            var held = new[] { Other, "/JellyEmu/assets/injection/BUNDLE.CSS", "/HomeLoadProbe/probe.js", "/WebClientFixesToo/x.js", "/website/x.js" }.Select(path => server.Get(root + path)).ToList();
            held.Add(server.Get(root + "/JellyfinEnhanced/script", dest: "script"));
            held.Add(server.Get(root + "/JellyfinEnhanced/looks", dest: "style"));
            held.Add(server.Get(root + "/JellyfinEnhanced/looks", accept: "text/css,*/*;q=0.1")); // over http
            // As Jellyfin sends a file any plugin has among its pages (DashboardController.cs 73-95).
            held.Add(server.Get(root + "/web/configurationpage", query: "?name=other.js"));
            held.Add(server.Get(root + "/web/ConfigurationPage", query: "?v=1&Name=Other.CSS"));
            held.Add(server.Get(root + "/web/ConfigurationPage", query: "?name=other", dest: "script"));
            var refused = new[] { "/api-docs/swagger/swagger-ui-bundle.js", "/api-docs/redoc/redoc.standalone.js", "/web/main.js", "/WEB/themes/dark/theme.css", "/Audiobooks/Client/player.js", "/audiobooks/Client/audiobooks.css", "/ServerControlInterface/sci.js", "/System/Info/Public", "/JellyfinEnhanced/script", "/Items/js", "/x.json" }.Select(path => server.Get(root + path)).ToList();
            refused.Add(server.Get(root + Other, "POST"));
            refused.Add(server.Get(root + Other, "HEAD"));
            refused.Add(server.Get(root + "/web/x", dest: "script"));
            refused.Add(server.Get(root + "/web/ConfigurationPage", query: "?name=Other"));
            refused.Add(server.Get(root + "/JellyfinEnhanced/data", dest: "empty"));
            check($"plugin-scripts: what isn't another plugin's script or style gets Jellyfin's own answer at once, Jellyfin's, DogEar's and Server Control Interface's files too ({at})", refused.All(r => r.IsCompletedSuccessfully && r.Result == 503), Say(refused));
            await Task.Delay(300);
            check($"plugin-scripts: other plugins' scripts and styles wait while Jellyfin starts, by their ending or by what the browser says ({at})", held.All(r => !r.IsCompleted), Say(held));
            server.Ready = true;
            await Settle(Task.WhenAll(held));
            check($"plugin-scripts: they are sent once Jellyfin is ready, a page's counted once ({at})", held.All(r => r.IsCompletedSuccessfully && r.Result == 200) && server.Stepped == 1, $"{Say(held)} {server.Stepped}");
            var after = server.Get(root + Other);
            check($"plugin-scripts: nothing waits after that ({at})", after.IsCompletedSuccessfully && after.Result == 200 && server.Stepped == 1, Say([after]));
        }

        var outside = new Server("/jellyfin").Get(Other);
        check("plugin-scripts: outside the base URL, where Jellyfin has nothing, no request waits", outside.IsCompletedSuccessfully && outside.Result == 503, Say([outside]));

        // Nothing sent, nothing counted: a file no plugin has, and a start that never ends.
        var none = new Server { Then = 404 };
        var missing = none.Get(Other);
        none.Ready = true;
        await Settle(missing);
        var endless = new Server();
        endless.Filter.ReadyWait = TimeSpan.FromMilliseconds(300);
        var limited = endless.Get(Other);
        await Settle(limited);
        check("plugin-scripts: a file no plugin sends isn't counted, nor one Jellyfin refuses past the wait", missing.IsCompletedSuccessfully && missing.Result == 404 && none.Stepped == 0 && limited.IsCompletedSuccessfully && limited.Result == 503 && endless.Stepped == 0, $"{Say([missing, limited])} {none.Stepped} {endless.Stepped}");

        // The bug, as Jellyfin has it.
        Plugin.Config.FixPluginScripts = false;
        await Left("switched off");
        Plugin.Config.FixPluginScripts = true;
        retiredByJellyfin(ScriptAtStart.FixId);
        await Left("retired");
        retirement(ScriptAtStart.FixId + "-after").OnStartup(new Version(12, 4, 0), Plugin.Config);

        async Task Left(string when)
        {
            var server = new Server();
            var (other, own) = (server.Get(Other), server.Get(Script));
            check($"plugin-scripts: {when}, the bug: another plugin's script is refused; this plugin's own still waits", other.IsCompletedSuccessfully && other.Result == 503 && !own.IsCompleted, Say([other, own]));
            server.Ready = true;
            await Settle(own);
            check($"plugin-scripts: {when}, nothing is counted", own.IsCompletedSuccessfully && own.Result == 200 && server.Stepped == 0, Say([own]));
        }
    }

    // Ended, or given up on: a wait that never ends fails its check.
    private static Task Settle(Task request) => Task.WhenAny(request, Task.Delay(10_000));

    private static string Say(IEnumerable<Task<int>> requests) => string.Join(" ", requests.Select(r => r.IsCompletedSuccessfully ? r.Result.ToString() : r.Status.ToString()));

    private sealed class Server
    {
        private readonly RequestDelegate _run;
        private readonly IServiceProvider _services;
        private readonly FixLog _log = new(NullLogger.Instance, null, () => "12.4");
        private volatile bool _ready;

        public Server(string baseUrl = "")
        {
            var host = Fake<IServerApplicationHost>.Of((m, _) => m.Name == "get_CoreStartupHasCompleted" ? _ready : null);
            var services = new ServiceCollection().AddLogging().AddSingleton(host).AddSingleton<IHostApplicationLifetime>(Lifetime)
                .AddSingleton(Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? new NetworkConfiguration { BaseUrl = baseUrl } : null));
            new PluginServiceRegistrator().RegisterServices(services, host);
            services.AddSingleton(_log);
            var provider = _services = services.BuildServiceProvider();
            var filters = provider.GetServices<IStartupFilter>().ToList();
            Filter = filters.OfType<ScriptAtStart>().Single();
            Action<IApplicationBuilder> build = app => app.Run(context =>
            {
                context.Response.StatusCode = _ready ? Then : 503;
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

        // What a request gets once Jellyfin is ready.
        public int Then { get; init; } = 200;

        // The last answer's size: nothing from the stand-in for Jellyfin.
        public long Sent { get; private set; }

        public int Stepped => _log.Status().Single(x => x.Id == ScriptAtStart.FixId).Count;

        public ScriptAtStart Filter { get; }

        public ApplicationLifetime Lifetime { get; } = new(NullLogger<ApplicationLifetime>.Instance);

        // The answer's status.
        public async Task<int> Get(string path, string method = "GET", string? dest = null, string query = "", string accept = "*/*", CancellationToken gone = default)
        {
            var context = new DefaultHttpContext { RequestAborted = gone, RequestServices = _services };
            (context.Request.Method, context.Request.Path) = (method, path);
            context.Request.Headers.Accept = accept;
            context.Request.QueryString = new QueryString(query);
            if (dest is not null)
            {
                context.Request.Headers["Sec-Fetch-Dest"] = dest; // https alone
            }

            var body = new MemoryStream();
            context.Response.Body = body;
            await _run(context);
            Sent = body.Length;
            return context.Response.StatusCode;
        }
    }
}
