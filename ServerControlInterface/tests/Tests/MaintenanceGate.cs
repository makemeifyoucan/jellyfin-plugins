// ---------------- Maintenance mode's gate, request by request
// The plugin registered as Jellyfin registers it, with Jellyfin's sign-in faked by token: "viewer" is a viewer's,
// "key" an API key's, "finishing" a viewer's on the device finishing its item, "stranger" a token Jellyfin doesn't take,
// "broken" one whose lookup throws. No route answers: a request the gate lets by gets ASP.NET Core's 404.
using System.Net;
using System.Text;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

static class MaintenanceGate
{
    public static async Task Run(Action<string, bool, string?> check)
    {
        var root = Directory.CreateTempSubdirectory("sci-gate-").FullName;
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
        var lookups = 0;
        var auth = Fake<IAuthorizationContext>.Of((_, args) =>
        {
            Interlocked.Increment(ref lookups);
            var request = args![0] is HttpContext context ? context.Request : (HttpRequest)args[0]!;
            return request.Headers["X-Emby-Token"].ToString() switch
            {
                "key" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, IsApiKey = true }),
                "finishing" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "finishing-tv" }),
                "stranger" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = false }),
                "broken" => Task.FromException<AuthorizationInfo>(new InvalidOperationException("no such token")),
                _ => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "viewer-tv" })
            };
        });
        var admin = new User("admin", "provider", "reset");
        admin.SetPermission(PermissionKind.IsAdministrator, true);
        var viewer = new User("viewer", "provider", "reset");
        var users = Fake<IUserManager>.Of((m, args) => m.Name == nameof(IUserManager.GetUserByName) ? (string?)args![0] switch { "admin" => admin, "viewer" => viewer, _ => null } : null);
        // One viewer playing on the device that will finish its item when maintenance mode is turned on with "finish".
        var playing = new SessionInfo(Fake<ISessionManager>.Of((_, _) => null), NullLogger.Instance)
        {
            DeviceId = "finishing-tv",
            DeviceName = "TV",
            UserName = "viewer",
            NowPlayingItem = new BaseItemDto { Id = Guid.NewGuid(), Name = "Film" }
        };
        var sessions = Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? new[] { playing } : null);

        var web = Path.Combine(root, "web");
        Directory.CreateDirectory(web);
        File.WriteAllText(Path.Combine(web, "index.html"), "<!DOCTYPE html><html><head></head><body></body></html>");
        var (app, baseUrl) = await TwoCopies.Host(web, TwoCopies.PathsIn(root), Fake<IPluginManager>.Of((_, _) => null), [typeof(Plugin).Assembly],
            services => services.AddSingleton(auth).AddSingleton(users).AddSingleton(sessions));
        try
        {
            await GateChecks(check, app.Services.GetRequiredService<MaintenanceService>(), baseUrl, () => lookups);
        }
        finally
        {
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }

    private static async Task GateChecks(Action<string, bool, string?> check, MaintenanceService maintenance, string baseUrl, Func<int> lookups)
    {
        using var http = new HttpClient();
        async Task<HttpResponseMessage> Send(string path, string? token = null, string? signIn = null)
        {
            var req = new HttpRequestMessage(signIn is null ? HttpMethod.Get : HttpMethod.Post, baseUrl + path);
            if (token is not null)
            {
                req.Headers.Add("X-Emby-Token", token);
            }

            if (signIn is not null)
            {
                req.Content = new StringContent("{\"Username\":\"" + signIn + "\",\"Pw\":\"x\"}", Encoding.UTF8, "application/json");
            }

            return await http.SendAsync(req);
        }

        bool LetBy(HttpResponseMessage r) => r.StatusCode == HttpStatusCode.NotFound && !r.Headers.Contains(MaintenanceStartupFilter.MarkHeader);
        string Code(HttpResponseMessage r) => r.Headers.TryGetValues("X-Application-Error-Code", out var v) ? string.Join(",", v) : string.Empty;
        string Seen(HttpResponseMessage r) => $"{(int)r.StatusCode} mark={r.Headers.Contains(MaintenanceStartupFilter.MarkHeader)} code={Code(r)}";

        var off = await Send("/UserViews", "viewer");
        check("gate: off, a viewer's request goes by, and nobody's sign-in is looked up", LetBy(off) && lookups() == 0, $"{Seen(off)} lookups={lookups()}");

        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null, CancellationToken.None);
        var refused = await Send("/UserViews", "viewer");
        var refusedText = await refused.Content.ReadAsStringAsync();
        check("gate: on, a viewer's request gets 403, marked, ParentalControl (jellyfin-web's \"Access is currently restricted\"), the message",
            refused.StatusCode == HttpStatusCode.Forbidden && refused.Headers.Contains(MaintenanceStartupFilter.MarkHeader) && Code(refused) == "ParentalControl" && refusedText == "Back soon",
            $"{Seen(refused)} {refusedText}");
        var again = await Send("/Items", "viewer");
        check("gate: the same token again: refused, its sign-in remembered (not looked up again)", again.StatusCode == HttpStatusCode.Forbidden && lookups() == 1, $"{Seen(again)} lookups={lookups()}");
        var open = await Send("/System/Info/Public", "viewer");
        var page = await Send("/web/index.html", "viewer");
        check("gate: on, what stays open goes by for a viewer too (the public system info, the web client)", LetBy(open) && page.StatusCode == HttpStatusCode.OK, $"{Seen(open)} {Seen(page)}");
        var anonymous = await Send("/UserViews");
        var key = await Send("/UserViews", "key");
        var stranger = await Send("/UserViews", "stranger");
        var broken = await Send("/UserViews", "broken");
        check("gate: on, a request with no token, an API key's, a token Jellyfin doesn't take, and one whose lookup throws go by (Jellyfin answers them)",
            LetBy(anonymous) && LetBy(key) && LetBy(stranger) && LetBy(broken), $"{Seen(anonymous)} {Seen(key)} {Seen(stranger)} {Seen(broken)}");
        var viewerIn = await Send("/Users/AuthenticateByName", signIn: "viewer");
        var viewerText = await viewerIn.Content.ReadAsStringAsync();
        var adminIn = await Send("/Users/AuthenticateByName", signIn: "admin");
        var unknownIn = await Send("/Users/AuthenticateByName", signIn: "nobody");
        check("gate: on, a viewer's sign-in gets a plain 403 (marked, no ParentalControl); an administrator's, and a name Jellyfin doesn't know, go by",
            viewerIn.StatusCode == HttpStatusCode.Forbidden && viewerIn.Headers.Contains(MaintenanceStartupFilter.MarkHeader) && Code(viewerIn) == string.Empty && viewerText == "Back soon"
            && LetBy(adminIn) && LetBy(unknownIn), $"{Seen(viewerIn)} {Seen(adminIn)} {Seen(unknownIn)}");

        // Off, a request forgets the sign-ins: on again, the viewer's is looked up afresh. "finish" lets the device
        // finishing its item by, and nobody else.
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        var between = await Send("/UserViews", "viewer");
        var before = lookups();
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null, CancellationToken.None);
        var stillRefused = await Send("/UserViews", "viewer");
        var finishing = await Send("/UserViews", "finishing");
        check("gate: off, a request forgets the sign-ins it remembered: on again, the viewer's is looked up afresh",
            LetBy(between) && stillRefused.StatusCode == HttpStatusCode.Forbidden && lookups() == before + 2, $"{Seen(between)} {Seen(stillRefused)} lookups {before} -> {lookups()}");
        check("gate: \"finish\": the device finishing its item goes by", LetBy(finishing), Seen(finishing));
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        var after = await Send("/UserViews", "viewer");
        check("gate: off again, the viewer's request goes by", LetBy(after), Seen(after));
    }
}
