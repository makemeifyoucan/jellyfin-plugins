// ---------------- plugin-scripts on the server: another plugin's script asked for while Jellyfin starts
// A server with the fix's routing policy, put together as Jellyfin 12.4's (Startup.cs 178-262): under its base URL, its web
// files and API docs, then its routing, then 503 until its start-up is done, then the controllers. The controller below is
// another plugin's.
using System.Reflection;
using System.Reflection.Emit;
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using static ScriptAtStartTests;

static class PluginScriptsTests
{
    private const string Other = "/jellyemu/assets/injection/bundle.js";
    private const string Script = "/JellyfinEnhanced/script";

    // What Chromium sent over http, to an address of the home network, from a page with index.html's referrer policy: for a
    // script, and for a page's own request too (a style's Accept: "text/css,*/*;q=0.1").
    private static readonly (string, string)[] OverHttp = [("Accept", "*/*"), ("User-Agent", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36")];

    public static async Task Run(Action<string, bool, string?> check, Func<string, FixRetirement> retirement, Func<string, FixRetirement> retiredByJellyfin)
    {
        retirement(PluginScripts.FixId).OnStartup(new Version(12, 4, 0), Plugin.Config);
        Plugin.Config.FixPluginScripts = true;
        foreach (var root in new[] { string.Empty, "/jellyfin" })
        {
            await using var server = await Server.Start(root);
            Task<string> Get(string path, params (string Name, string Value)[] headers) => server.Ask(root + path, headers);
            var held = new[]
            {
                Get(Other), Get("/JellyEmu/assets/injection/BUNDLE.CSS"), Get("/jellyemu/assets/injection/module.mjs"), Get("/Audiobooks/Client/player.js"),
                Get("/web/configurationpage?name=other.js"), Get("/web/ConfigurationPage?v=1&Name=Other.CSS"), Get("/web/ConfigurationPage?name=other", ("Sec-Fetch-Dest", "script")),
                Get(Script, ("Sec-Fetch-Dest", "script")), Get("/JellyfinEnhanced/looks", ("Sec-Fetch-Dest", "style")),
                Get("/JellyfinEnhanced/looks", ("Accept", "text/css,*/*;q=0.1")), Get(Script, OverHttp), Get(Script, OverHttp[0], ("User-Agent", "JellyfinMediaPlayer 1.12.0 (linux-x86_64 6.1)")),
            };
            var refused = new[]
            {
                Get(Script), Get(Script, [.. OverHttp, ("Sec-Fetch-Dest", "empty")]), Get(Script, [.. OverHttp, ("Range", "bytes=0-")]),
                Get(Script, [.. OverHttp, ("Authorization", "MediaBrowser Token=x")]), Get(Script, [.. OverHttp, ("X-Emby-Token", "x")]), Get(Script, ("Accept", "application/json"), OverHttp[1]),
                Get("/ServerControlInterface/Ping", OverHttp), Get("/web/ConfigurationPage?name=Other", ("Accept", "text/html")), Get("/nobody/has/this.js"), server.Ask(root + Other, [], HttpMethod.Post),
            };
            await Settle(Task.WhenAll(refused));
            check($"plugin-scripts: what no plugin sends, or isn't a script or a style, gets Jellyfin's own answer at once (base URL \"{root}\")", Got("503", refused), Say(refused));
            var sent = new[] { Get("/web/main.js"), Get("/api-docs/swagger/swagger-ui.css"), Get("/MyTheme/theme.css") };
            await Settle(Task.WhenAll(sent));
            check($"plugin-scripts: Jellyfin's own files, and what a plugin's startup filter answers, are sent at once (base URL \"{root}\")", Got("200", sent), Say(sent));
            await Task.Delay(300);
            check($"plugin-scripts: plugins' scripts and styles wait while Jellyfin starts, by their ending or by what the browser says (base URL \"{root}\")", held.All(r => !r.IsCompleted), Say(held));
            server.Ready = true;
            await Settle(Task.WhenAll(held));
            check($"plugin-scripts: they are sent once Jellyfin is ready, a page's counted once (base URL \"{root}\")", Got("200", held) && server.Stepped == 1, $"{Say(held)} {server.Stepped}");
            check($"plugin-scripts: nothing waits after that (base URL \"{root}\")", await Get(Other) == "200" && server.Stepped == 1, null);
        }

        await using (var server = await Server.Start())
        {
            var missing = server.Ask("/jellyemu/assets/injection/none.js");
            using var gone = new CancellationTokenSource();
            var left = server.Ask(Other, [], gone: gone.Token);
            var stopped = server.Ask(Other);
            await Task.Delay(300);
            gone.Cancel();
            await Settle(left);
            check("plugin-scripts: the wait ends when the device has gone, for that device alone", left.IsCompleted && !stopped.IsCompleted, Say([left, stopped]));
            server.Stop();
            await Settle(Task.WhenAll(missing, stopped));
            check("plugin-scripts: and when Jellyfin stops; one still refused isn't counted", stopped.IsCompleted && missing.IsCompleted && server.Stepped == 0, $"{Say([stopped, missing])} {server.Stepped}");
        }

        await using (var server = await Server.Start())
        {
            var missing = server.Ask("/jellyemu/assets/injection/none.js");
            var data = server.Ask("/JellyfinEnhanced/data", OverHttp);
            await Task.Delay(200);
            server.Ready = true;
            await Settle(Task.WhenAll(missing, data));
            check("plugin-scripts: a file the plugin doesn't have isn't counted, nor what a page's own request got", Got("404", missing) && Got("200", data) && server.Stepped == 0, $"{Say([missing, data])} {server.Stepped}");
            var policy = server.Services.GetServices<MatcherPolicy>().OfType<PluginScripts>().Single();
            check("plugin-scripts: of Jellyfin's own controllers it looks at one action, which sends plugins' files", !policy.AppliesToEndpoints([Jellyfins("GetPublicSystemInfo"), Jellyfins("TmdbClientConfiguration", "MediaBrowser.Providers")]) && policy.AppliesToEndpoints([Jellyfins("GetDashboardConfigurationPage")]), null);
        }

        await using (var server = await Server.Start())
        {
            var kept = server.Ask("/jellyemu/assets/injection/bundle.js", [("If-None-Match", "\"1\"")]);
            await Task.Delay(200);
            server.Ready = true;
            await Settle(kept);
            check("plugin-scripts: a script the device has kept counts too", Got("304", kept) && server.Stepped == 1, $"{Say([kept])} {server.Stepped}");
        }

        // A browser has six connections to a server: a page that asks a plugin something every few seconds keeps some.
        await using (var server = await Server.Start())
        {
            var asked = new List<Task<string>>();
            for (var i = 0; i < 6; i++)
            {
                asked.Add(server.Ask($"/JellyfinEnhanced/data?t={i}", OverHttp));
                await Task.Delay(50);
            }

            var others = new[] { server.Ask(Script, OverHttp), server.Ask("/JellyfinEnhanced/data", [OverHttp[0], ("User-Agent", "Mozilla/5.0 (another device)")]) };
            await Settle(Task.WhenAll(asked.Skip(3)));
            await Task.Delay(200);
            check("plugin-scripts: of what only might be a script, three wait at once for one address and device", Got("503", [.. asked.Skip(3)]) && asked.Take(3).Concat(others).All(r => !r.IsCompleted), Say(asked.Concat(others)));
            server.Ready = true;
            await Settle(Task.WhenAll(asked.Concat(others)));
            check("plugin-scripts: and those are answered once Jellyfin is ready", Got("200", [.. asked.Take(3), .. others]), Say(asked.Concat(others)));
        }

        var registered = new ServiceCollection();
        new PluginServiceRegistrator().RegisterServices(registered, Fake<IServerApplicationHost>.Of((_, _) => null));
        check("plugin-scripts: the plugin registers it as routing looks for it", registered.Count(s => s.ServiceType == typeof(MatcherPolicy) && s.ImplementationType == typeof(PluginScripts) && s.Lifetime == ServiceLifetime.Singleton) == 1, null);

        // The bug, as Jellyfin has it.
        Plugin.Config.FixPluginScripts = false;
        await Left("switched off");
        Plugin.Config.FixPluginScripts = true;
        retiredByJellyfin(PluginScripts.FixId);
        await Left("retired");
        retirement(PluginScripts.FixId + "-after").OnStartup(new Version(12, 4, 0), Plugin.Config);

        async Task Left(string when)
        {
            await using var server = await Server.Start();
            var other = server.Ask(Other);
            await Settle(other);
            check($"plugin-scripts: {when}, the bug: another plugin's script is refused", Got("503", other) && server.Stepped == 0, Say([other]));
        }
    }

    // An action of one of Jellyfin's controllers, as routing has it.
    private static RouteEndpoint Jellyfins(string action, string assembly = "Jellyfin.Api")
    {
        var type = AssemblyBuilder.DefineDynamicAssembly(new AssemblyName(assembly), AssemblyBuilderAccess.Run).DefineDynamicModule("m").DefineType("C").CreateType();
        return new RouteEndpoint(_ => Task.CompletedTask, Microsoft.AspNetCore.Routing.Patterns.RoutePatternFactory.Parse("/x"), 0, new EndpointMetadataCollection(new ControllerActionDescriptor { ActionName = action, ControllerTypeInfo = type.GetTypeInfo() }), null);
    }

    private sealed class Server : IAsyncDisposable
    {
        private readonly HttpClient _http = new();
        private readonly FixLog _log = new(NullLogger.Instance, null, () => "12.4");
        private WebApplication _app = null!; // Start sets it
        private volatile bool _ready;

        public bool Ready { set => _ready = value; }

        public int Stepped => _log.Status().Single(x => x.Id == PluginScripts.FixId).Count;

        public IServiceProvider Services => _app.Services;

        public static async Task<Server> Start(string baseUrl = "")
        {
            var server = new Server();
            var host = Fake<IServerApplicationHost>.Of((m, _) => m.Name == "get_CoreStartupHasCompleted" ? server._ready : null);
            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Services.AddSingleton(host).AddSingleton(server._log).AddSingleton<MatcherPolicy, PluginScripts>();
            builder.Services.AddControllers().ConfigureApplicationPartManager(parts =>
            {
                parts.ApplicationParts.Clear();
                parts.FeatureProviders.Clear();
                parts.FeatureProviders.Add(new OnlyOther());
            });
            server._app = builder.Build();
            server._app.Map(baseUrl, jellyfin =>
            {
                jellyfin.Use((context, rest) => context.Request.Path.Value is "/web/main.js" or "/api-docs/swagger/swagger-ui.css" or "/MyTheme/theme.css" ? context.Response.WriteAsync("sent") : rest(context));
                jellyfin.UseRouting();
                jellyfin.Use((context, rest) =>
                {
                    if (server._ready)
                    {
                        return rest(context);
                    }

                    context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                    return context.Response.WriteAsync("starting");
                });
                jellyfin.UseEndpoints(endpoints => endpoints.MapControllers());
            });
            await server._app.StartAsync();
            return server;
        }

        // The answer's status.
        public async Task<string> Ask(string path, (string Name, string Value)[]? headers = null, HttpMethod? method = null, CancellationToken gone = default)
        {
            using var request = new HttpRequestMessage(method ?? HttpMethod.Get, _app.Urls.First() + path);
            foreach (var (name, value) in headers ?? [])
            {
                request.Headers.TryAddWithoutValidation(name, value);
            }

            using var answer = await _http.SendAsync(request, gone);
            return ((int)answer.StatusCode).ToString();
        }

        public void Stop() => _app.Lifetime.StopApplication();

        public async ValueTask DisposeAsync()
        {
            _ready = true;
            await _app.StopAsync();
            await _app.DisposeAsync();
            _http.Dispose();
        }
    }

    private sealed class OnlyOther : Microsoft.AspNetCore.Mvc.ApplicationParts.IApplicationFeatureProvider<ControllerFeature>
    {
        public void PopulateFeature(IEnumerable<Microsoft.AspNetCore.Mvc.ApplicationParts.ApplicationPart> parts, ControllerFeature feature) => feature.Controllers.Add(typeof(OtherPluginController).GetTypeInfo());
    }
}

// JellyEmu's files, and others'.
[ApiController]
[Route("")]
public sealed class OtherPluginController : ControllerBase
{
    [HttpGet("jellyemu/assets/injection/{file}")]
    [HttpPost("jellyemu/assets/injection/{file}")]
    public ActionResult Emu(string file) => file.StartsWith("none", StringComparison.Ordinal) ? NotFound()
        : Request.Headers.IfNoneMatch.Count > 0 ? StatusCode(StatusCodes.Status304NotModified) : Content("sent", file.EndsWith("css", StringComparison.OrdinalIgnoreCase) ? "text/css" : "text/javascript");

    [HttpGet("Audiobooks/Client/player.js")]
    [HttpGet("ServerControlInterface/Ping")]
    [HttpGet("JellyfinEnhanced/script")]
    [HttpGet("JellyfinEnhanced/looks")]
    [HttpGet("web/ConfigurationPage")]
    public ActionResult Any() => Content("sent", "application/x-javascript");

    [HttpGet("JellyfinEnhanced/data")]
    public ActionResult Data() => Ok(new { sent = true });
}
