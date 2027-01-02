// ---------------- Maintenance mode's gate, request by request
// The plugin registered as Jellyfin registers it, with Jellyfin's sign-in faked by token: "viewer" is a viewer's,
// "key" an API key's, "finishing" a viewer's on the device finishing its item, "copied" the same viewer's on another
// device that names that one (Jellyfin takes the device's id from the request's own header), "borrowed" another viewer's
// that does, "stranger" a token Jellyfin doesn't take, "broken" one whose lookup throws, "shaky" an administrator's whose
// lookup throws the first time. No route answers but the
// sign-ins' (SignInActions, below): another request the gate lets by gets ASP.NET Core's 404. Around the gate, a
// middleware outside it catches what comes up through it (as Jellyfin's own exception middleware would), and one inside it
// throws for /Throws; the server has a CORS policy that allows any origin.
using System.ComponentModel.DataAnnotations;
using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using MediaBrowser.Common.Net;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller.Authentication;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Events.Authentication;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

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
        var admin = Administrator("admin");
        var viewer = new User("viewer", "provider", "reset");
        var other = new User("other", "provider", "reset");
        User[] everyone = [admin, viewer, other, new User("promoted", "provider", "reset"), Administrator("demoted")];
        var lookups = 0;
        var shaken = false;
        var auth = Fake<IAuthorizationContext>.Of((_, args) =>
        {
            Interlocked.Increment(ref lookups);
            var request = args![0] is HttpContext context ? context.Request : (HttpRequest)args[0]!;
            var app = request.Headers["X-App"].ToString(); // the app and device a sign-in names
            AuthorizationInfo As(User user, string device, string? client = "App") => new() { IsAuthenticated = true, Token = request.Headers["X-Emby-Token"], Client = client, DeviceId = device, User = user };
            return request.Headers["X-Emby-Token"].ToString() switch
            {
                "key" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, IsApiKey = true }),
                "finishing" or "copied" => Task.FromResult(As(viewer, "finishing-tv")),
                "borrowed" => Task.FromResult(As(other, "finishing-tv")),
                // A phone's token: the phone's own requests and, naming no device, a Chromecast's for its stream, which
                // Jellyfin takes for the phone's (AuthorizationContext.cs:146-148 in 12.4). Its reports name the Chromecast.
                "phone" or "browser" => Task.FromResult(request.Headers["X-Cast"].Count > 0 ? As(viewer, "cast", "Chromecast") : As(viewer, "phone")),
                "stranger" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = false, Token = "stranger" }),
                "broken" => Task.FromException<AuthorizationInfo>(new InvalidOperationException("database is locked")),
                "shaky" => (shaken = !shaken) ? Task.FromException<AuthorizationInfo>(new InvalidOperationException("database is locked")) : Task.FromResult(As(admin, "desk")),
                "" => Task.FromResult(app.Length == 0 ? new AuthorizationInfo() : new AuthorizationInfo { Client = app, DeviceId = app, Device = app, Version = "1" }),
                _ => Task.FromResult(As(other, "viewer-tv"))
            };
        });
        // As Jellyfin's UserManager, the empty id and a blank name throw (noted: the gate shouldn't ask).
        var blankLookups = 0;
        object Blank()
        {
            Interlocked.Increment(ref blankLookups);
            throw new ArgumentException("Guid can't be empty, or invalid username");
        }

        var signIns = new SignIns();
        var users = Fake<IUserManager>.Of((m, args) => m.Name switch
        {
            nameof(IUserManager.GetUserByName) => string.IsNullOrWhiteSpace((string?)args![0]) ? Blank() : everyone.FirstOrDefault(u => u.Username == (string)args[0]!),
            nameof(IUserManager.GetUserById) => (Guid)args![0]! == Guid.Empty ? Blank() : everyone.FirstOrDefault(u => u.Id == (Guid)args[0]!),
            nameof(IUserManager.AuthenticateUser) => signIns.Check((string)args![0]!, (string?)args[1], (bool)args[3]!, everyone),
            _ => null
        });
        // A viewer playing on the device that will finish its item when maintenance mode is turned on with "finish", and on a
        // Chromecast that the same viewer's phone started.
        var playing = Services.Playing("finishing"); // on the device finishing-tv
        var cast = Services.Playing("cast");
        (playing.UserId, playing.Client) = (viewer.Id, "App");
        (cast.UserId, cast.Client, cast.DeviceId) = (viewer.Id, "Chromecast", "cast");
        var sessions = Fake<ISessionManager>.Of((m, args) => m.Name switch
        {
            "get_Sessions" => new[] { playing, cast },
            nameof(ISessionManager.AuthenticateDirect) => signIns.Direct((AuthenticationRequest)args![0]!),
            _ => null
        });
        var events = Fake<IEventManager>.Of((m, args) =>
        {
            if (m.Name == nameof(IEventManager.PublishAsync) && args![0] is AuthenticationRequestEventArgs failed)
            {
                signIns.Recorded.Add($"{failed.Username} {failed.App}");
            }

            return null;
        });

        // Jellyfin's Base URL, as it was when it started.
        var settings = new NetworkConfiguration { BaseUrl = "/jellyfin" };
        var network = Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? settings : null);
        var web = Path.Combine(root, "web");
        Directory.CreateDirectory(web);
        File.WriteAllText(Path.Combine(web, "index.html"), "<!DOCTYPE html><html><head></head><body></body></html>");
        var thrown = new List<string>();
        var caught = new List<string>();
        var gateLog = new List<string>();
        var (app, baseUrl) = await TwoCopies.Host(web, TwoCopies.PathsIn(root), Fake<IPluginManager>.Of((_, _) => null), [typeof(Plugin).Assembly],
            services => services.AddSingleton(network).AddSingleton(auth).AddSingleton(users).AddSingleton(sessions).AddSingleton(events).AddSingleton(signIns).AddSingleton<ILogger<MaintenanceStartupFilter>>(new Lines<MaintenanceStartupFilter>(gateLog)).AddSingleton<IStartupFilter>(Catches(caught)).AddCors(o => o.AddDefaultPolicy(p => p.AllowAnyOrigin())),
            services => services.AddSingleton<IStartupFilter>(Throws(thrown)), null, typeof(MaintenanceGate).Assembly);
        try
        {
            var maintenance = app.Services.GetRequiredService<MaintenanceService>();
            using var http = new HttpClient();
            await GateChecks(check, maintenance, http, baseUrl, () => lookups);
            await FinishChecks(check, app.Services, http, baseUrl, playing, cast);
            await AgainChecks(check, app.Services, http, baseUrl, cast);
            await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
            await MoreGateChecks(check, http, baseUrl, gateLog, thrown, caught);
            await SignInChecks(check, http, baseUrl, viewer.Id, admin.Id, signIns, () => blankLookups);
            await CutOffSignIn(check, new Uri(baseUrl), gateLog, caught);
            settings.BaseUrl = string.Empty; // changed since: Jellyfin serves under the old one until it restarts
            var info = await Request(http, HttpMethod.Get, baseUrl + "/jellyfin/System/Info", "viewer");
            var items = await Request(http, HttpMethod.Get, baseUrl + "/jellyfin/UserViews", "viewer");
            check("gate: the Base URL Jellyfin started with counts, also once another is saved (a page loaded meanwhile would lose its sign-in)", LetBy(info) && Refused(items), Seen(info) + " " + Seen(items));
            await OverMeanwhile(check, maintenance, http, baseUrl, signIns);
            await ModeChecks(check, maintenance, http, baseUrl);
            signIns.Clear();
            var offSignIn = await Request(http, HttpMethod.Post, baseUrl + "/Users/AuthenticateByName", body: Named("viewer"), app: "Phone");
            check("gate: off, a sign-in is Jellyfin's alone", offSignIn.StatusCode == HttpStatusCode.OK && signIns.Said() == "viewer/check viewer/token", $"{Seen(offSignIn)} {signIns.Said()}");
        }
        finally
        {
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }

    private static async Task GateChecks(Action<string, bool, string?> check, MaintenanceService maintenance, HttpClient http, string baseUrl, Func<int> lookups)
    {
        Task<HttpResponseMessage> Send(string path, string? token = null) => Request(http, HttpMethod.Get, baseUrl + path, token);
        var off = await Send("/UserViews", "viewer");
        check("gate: off, a viewer's request goes by, and nobody's sign-in is looked up", LetBy(off) && lookups() == 0, $"{Seen(off)} lookups={lookups()}");

        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
        var refused = await Send("/UserViews", "viewer");
        var refusedText = await refused.Content.ReadAsStringAsync();
        check("gate: on, a viewer's request gets 403, marked, ParentalControl (jellyfin-web's \"Access is currently restricted\"), the message",
            refused.StatusCode == HttpStatusCode.Forbidden && refused.Headers.Contains(MaintenanceStartupFilter.MarkHeader) && Code(refused) == "ParentalControl" && refusedText == "Back soon",
            $"{Seen(refused)} {refusedText}");
        var open = await Send("/System/Info/Public", "viewer");
        var page = await Send("/web/index.html", "viewer");
        check("gate: on, what stays open goes by for a viewer too (the public system info, the web client)", LetBy(open) && page.StatusCode == HttpStatusCode.OK, $"{Seen(open)} {Seen(page)}");
        var anonymous = await Send("/UserViews");
        var key = await Send("/UserViews", "key");
        var stranger = await Send("/UserViews", "stranger");
        check("gate: on, a request with no token, an API key's and a token Jellyfin doesn't take go by (Jellyfin answers them)",
            LetBy(anonymous) && LetBy(key) && LetBy(stranger), $"{Seen(anonymous)} {Seen(key)} {Seen(stranger)}");
        var before = lookups();
        var asStranger = await Request(http, HttpMethod.Get, baseUrl + "/UserViews?ApiKey=one", "stranger");
        var asViewer = await Request(http, HttpMethod.Get, baseUrl + "/UserViews?ApiKey=one", "viewer");
        check("gate: each request's sign-in is Jellyfin's answer for that request, never an earlier one's", LetBy(asStranger) && Refused(asViewer) && lookups() == before + 2, $"{Seen(asStranger)} {Seen(asViewer)} lookups {before} -> {lookups()}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        var after = await Send("/UserViews", "viewer");
        check("gate: off again, the viewer's request goes by", LetBy(after), Seen(after));
    }

    // "finish" lets by the sign-in each device reports its playback with. Off before and after.
    private static async Task FinishChecks(Action<string, bool, string?> check, IServiceProvider services, HttpClient http, string baseUrl, SessionInfo playing, SessionInfo cast)
    {
        var maintenance = services.GetRequiredService<MaintenanceService>();
        Task<HttpResponseMessage> Send(string path, string token) => Request(http, HttpMethod.Get, baseUrl + path, token);
        Task Progress(SessionInfo session, string? token, bool casting = false, bool automated = false) => Reported(services, new PlaybackProgressEventArgs { Session = session, IsAutomated = automated }, token, casting);

        // Starting as maintenance mode comes on: the item shows, the start's report isn't through yet.
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
        var early = await Send("/UserViews", "finishing");
        await Reported(services, new PlaybackStartEventArgs { Session = playing }, "finishing");
        var through = await Send("/UserViews", "finishing");
        var others = await Send("/UserViews", "copied");
        var elses = await Send("/UserViews", "borrowed");
        check("gate: \"finish\": a device that was starting passes at once, and with any sign-in of its user's to its item's end (its stream's may not be the one it reports with)",
            LetBy(early) && LetBy(through) && LetBy(others) && Refused(elses), $"{Seen(early)} {Seen(through)} {Seen(others)} {Seen(elses)}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);

        // Reports that tell nothing of a session's own sign-in: Jellyfin's own between two, one made in another's request.
        await Reported(services, new PlaybackStartEventArgs { Session = cast, PlaySessionId = "cast" }, "phone", casting: true);
        await Progress(playing, "copied", automated: true);
        await Progress(playing, null);
        await Progress(playing, "borrowed");
        await Progress(playing, "phone");
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
        var finishing = await Send("/UserViews", "finishing");
        var copied = await Send("/UserViews", "copied");
        var copiedStream = await Send($"/Videos/{playing.NowPlayingItem.Id}/stream", "copied");
        var borrowed = await Send("/UserViews", "borrowed");
        check("gate: \"finish\": the sign-in the device plays with goes by; another of the same viewer's naming that device, or asking for the item's stream, doesn't, nor another viewer's",
            LetBy(finishing) && Refused(copied) && Refused(copiedStream) && Refused(borrowed), $"{Seen(finishing)} {Seen(copied)} {Seen(copiedStream)} {Seen(borrowed)}");
        var stillRefused = await Send("/UserViews", "viewer");
        check("gate: \"finish\": a viewer who wasn't playing doesn't", Refused(stillRefused), Seen(stillRefused));
        await CastChecks(check, services, http, baseUrl, cast);
        await maintenance.TurnOffAsync("admin", Guid.Empty);

        // Two sign-ins reported the same item (two phones on a Chromecast: its stream keeps the first's), then one the next.
        await Progress(playing, "copied");
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
        var first = await Send("/UserViews", "finishing");
        var second = await Send("/UserViews", "copied");
        playing.NowPlayingItem = new BaseItemDto { Id = Guid.NewGuid(), Name = "Next" };
        await Reported(services, new PlaybackStartEventArgs { Session = playing }, "finishing");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
        var next = await Send("/UserViews", "finishing");
        var gone = await Send("/UserViews", "copied");
        check("gate: \"finish\": every sign-in that reported the item counts, none from the item before", LetBy(first) && LetBy(second) && LetBy(next) && Refused(gone), $"{Seen(first)} {Seen(second)} {Seen(next)} {Seen(gone)}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
    }

    // A Chromecast: the same item again, by another sign-in; then paused for so long that Jellyfin takes it as ended; then
    // an item whose start wasn't told (Jellyfin itself started since). Off before and after.
    private static async Task AgainChecks(Action<string, bool, string?> check, IServiceProvider services, HttpClient http, string baseUrl, SessionInfo cast)
    {
        var maintenance = services.GetRequiredService<MaintenanceService>();
        async Task<List<HttpResponseMessage>> Streams(params string[] asked) // each "<token> <playback>", with maintenance on
        {
            await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
            var answers = new List<HttpResponseMessage>();
            foreach (var a in asked.Select(a => a.Split(' ')))
            {
                answers.Add(await Request(http, HttpMethod.Get, $"{baseUrl}/Videos/{cast.NowPlayingItem.Id}/hls1/main/1.ts?PlaySessionId={a[1]}", a[0]));
            }

            await maintenance.TurnOffAsync("admin", Guid.Empty);
            return answers;
        }

        string Saw(List<HttpResponseMessage> answers) => string.Join(" / ", answers.Select(Seen));
        await Reported(services, new PlaybackStartEventArgs { Session = cast, PlaySessionId = "again" }, "browser", casting: true);
        var again = await Streams("phone again", "phone before", "browser before");
        check("gate: \"finish\": a stream that names the playback goes on, with a sign-in of its user's that hasn't reported it; a sign-in that only played the item before doesn't count",
            LetBy(again[0]) && Refused(again[1]) && LetBy(again[2]), Saw(again));

        await Reported(services, new PlaybackStartEventArgs { Session = cast, PlaySessionId = "again" }, "phone", casting: true); // told twice
        foreach (var hears in services.GetServices<IEventConsumer<PlaybackStopEventArgs>>().OfType<PlayingSignIns>().Cast<IEventConsumer<PlaybackStopEventArgs>>())
        {
            await hears.OnEvent(new PlaybackStopEventArgs { Session = cast });
        }

        await Reported(services, new PlaybackProgressEventArgs { Session = cast, PlaySessionId = "again" }, "phone", casting: true);
        var paused = await Streams("browser none", "phone none", "viewer none");
        check("gate: \"finish\": a stream goes on with the sign-in it began with, also once Jellyfin took a long pause for the end, or the start was told twice",
            LetBy(paused[0]) && LetBy(paused[1]) && Refused(paused[2]), Saw(paused));

        cast.NowPlayingItem = new BaseItemDto { Id = Guid.NewGuid(), Name = "Since before" };
        await Reported(services, new PlaybackProgressEventArgs { Session = cast, PlaySessionId = "since" }, "browser", casting: true);
        var since = await Streams("phone none", "browser none", "borrowed none");
        check("gate: \"finish\": of a playback whose start wasn't told (Jellyfin itself started since), any of its viewer's sign-ins can stream the item, nobody else's",
            LetBy(since[0]) && LetBy(since[1]) && Refused(since[2]), Saw(since));
    }

    // "finish", on: a Chromecast, with the sign-in of the phone that started it, then another's.
    private static async Task CastChecks(Action<string, bool, string?> check, IServiceProvider services, HttpClient http, string baseUrl, SessionInfo cast)
    {
        Task<HttpResponseMessage> Send(string path, string token) => Request(http, HttpMethod.Get, baseUrl + path, token);
        Task<HttpResponseMessage> CastReports(string token) => http.SendAsync(new HttpRequestMessage(HttpMethod.Post, baseUrl + "/Sessions/Playing/Progress") { Headers = { { "X-Emby-Token", token }, { "X-Cast", "1" } } });
        var castStream = await Send($"/Videos/{cast.NowPlayingItem.Id}/hls1/main/0.ts", "phone");
        var castReport = await CastReports("phone");
        var castNew = await Send($"/Audio/{Guid.NewGuid()}/universal", "phone");
        var phone = await Send("/UserViews", "phone");
        check("gate: \"finish\": a Chromecast's stream, asked for with its phone's token alone, goes by, and its reports; another item's, or anything else of the phone's, doesn't",
            LetBy(castStream) && LetBy(castReport) && Refused(castNew) && Refused(phone), $"{Seen(castStream)} {Seen(castReport)} {Seen(castNew)} {Seen(phone)}");

        // A browser that opens Jellyfin now speaks to the Chromecast, whose reports come with its token from then on.
        var browsers = await CastReports("browser");
        await Reported(services, new PlaybackProgressEventArgs { Session = cast }, "browser", casting: true);
        var browser = await Send($"/Videos/{cast.NowPlayingItem.Id}/hls1/main/1.ts", "browser");
        var castStill = await Send($"/Videos/{cast.NowPlayingItem.Id}/hls1/main/1.ts", "phone");
        check("gate: \"finish\": a Chromecast's reports pass with the sign-in of a browser that spoke to it since, which gets nothing else by that; its stream goes on",
            LetBy(browsers) && Refused(browser) && LetBy(castStill), $"{Seen(browsers)} {Seen(browser)} {Seen(castStill)}");
    }

    // What Jellyfin raises as it handles the report a session's device sends with this token (none: no request), its
    // authentication done (12.4's CustomAuthenticationHandler.cs:60-71).
    private static async Task Reported<T>(IServiceProvider services, T report, string? token, bool casting = false)
        where T : PlaybackProgressEventArgs
    {
        var request = services.GetRequiredService<IHttpContextAccessor>();
        if (token is not null)
        {
            var context = new DefaultHttpContext { Request = { Headers = { ["X-Emby-Token"] = token } } };
            if (casting)
            {
                context.Request.Headers["X-Cast"] = "1";
            }

            var who = await services.GetRequiredService<IAuthorizationContext>().GetAuthorizationInfo(context);
            context.User = new ClaimsPrincipal(new ClaimsIdentity([new("Jellyfin-UserId", who.UserId.ToString("N")), new("Jellyfin-DeviceId", who.DeviceId!), new("Jellyfin-Client", who.Client!), new("Jellyfin-Token", who.Token!)], "test"));
            request.HttpContext = context;
        }

        await services.GetServices<IEventConsumer<T>>().Single(c => c is PlayingSignIns).OnEvent(report);
        request.HttpContext = null;
    }

    // On ("now"): a lookup that fails, the gate beside the rest of the pipeline, and its refusal's CORS headers.
    private static async Task MoreGateChecks(Action<string, bool, string?> check, HttpClient http, string baseUrl, List<string> gateLog, List<string> thrown, List<string> caught)
    {
        var broken = await Request(http, HttpMethod.Get, baseUrl + "/UserViews", "broken", origin: "http://tv.example");
        check("gate: a request whose sign-in can't be looked up for now isn't let by, nor told as maintenance: 503, readable from another origin, a warning in the log",
            broken.StatusCode == HttpStatusCode.ServiceUnavailable && !broken.Headers.Contains(MaintenanceStartupFilter.MarkHeader) && Header(broken, "Access-Control-Allow-Origin") == "*" && gateLog.Count == 1 && gateLog[0].Contains("couldn't tell who asks", StringComparison.Ordinal),
            $"{Seen(broken)} {string.Join(" | ", gateLog)}");

        var shaky = await Request(http, HttpMethod.Get, baseUrl + "/UserViews", "shaky");
        check("gate: one that can be looked up the second time goes by, as it would have from Jellyfin's own lookup", LetBy(shaky) && gateLog.Count == 1, $"{Seen(shaky)} {gateLog.Count}");

        var throws = await Request(http, HttpMethod.Get, baseUrl + "/Throws", "key");
        check("gate: what the rest of the pipeline throws runs once and goes on up (not taken for the gate's own failure and run again)",
            thrown.Count == 1 && caught.Count == 1 && throws.StatusCode == HttpStatusCode.InternalServerError, $"thrown={thrown.Count} caught={caught.Count} {(int)throws.StatusCode}");

        var cross = await Request(http, HttpMethod.Get, baseUrl + "/UserViews", "viewer", origin: "http://tv.example");
        var allowed = Header(cross, "Access-Control-Allow-Origin");
        var exposed = Header(cross, "Access-Control-Expose-Headers");
        check("gate: a refusal carries the server's CORS headers, so a client on another origin can read it, and still exposes its own",
            Refused(cross) && allowed == "*" && exposed.Contains("X-Application-Error-Code", StringComparison.Ordinal) && exposed.Contains(MaintenanceStartupFilter.MarkHeader, StringComparison.Ordinal),
            $"{Seen(cross)} allow={allowed} expose={exposed}");
    }

    // On ("now"): sign-ins, as Jellyfin reads them (SignInActions).
    private static async Task SignInChecks(Action<string, bool, string?> check, HttpClient http, string baseUrl, Guid viewerId, Guid adminId, SignIns signIns, Func<int> blankLookups)
    {
        Task<HttpResponseMessage> Post(string path, HttpContent? body = null, string? app = "Phone", string? token = null) => Request(http, HttpMethod.Post, baseUrl + path, token, body, app: app);
        Task<HttpResponseMessage> ByName(string name, string password = SignIns.Right, string? token = null) => Post("/Users/AuthenticateByName", Named(name, password), token: token);
        StringContent Json(string json, Encoding? encoding = null) => new(json, encoding ?? Encoding.UTF8, "application/json");
        bool SignInRefused(HttpResponseMessage r) => r.StatusCode == HttpStatusCode.Forbidden && r.Headers.Contains(MaintenanceStartupFilter.MarkHeader) && Code(r) == string.Empty;
        bool In(HttpResponseMessage r) => r.StatusCode == HttpStatusCode.OK && !r.Headers.Contains(MaintenanceStartupFilter.MarkHeader);
        async Task<string> Whole(HttpResponseMessage r) => $"{(int)r.StatusCode} {string.Join(",", r.Headers.Where(h => h.Key != "Date").Select(h => h.Key))} {await r.Content.ReadAsStringAsync()}";

        signIns.Clear();
        var viewerIn = await ByName("viewer");
        var viewerText = await viewerIn.Content.ReadAsStringAsync();
        check("sign-in: a viewer's gets a plain 403 (marked, no ParentalControl) with the message, and no token of Jellyfin's (it would end the one the device has)",
            SignInRefused(viewerIn) && viewerText == "Back soon" && viewerIn.Content.Headers.ContentType?.ToString() == MaintenanceStartupFilter.RefusalType && signIns.Said() == "viewer/check", $"{Seen(viewerIn)} {viewerText} {signIns.Said()}");
        signIns.Clear();
        var adminIn = await ByName("admin");
        var onViewers = await ByName("admin", token: "viewer");
        check("sign-in: an administrator's goes by, where a viewer is signed in too, and is Jellyfin's alone", In(adminIn) && In(onViewers) && signIns.Said() == "admin/check admin/token admin/check admin/token", $"{Seen(adminIn)} {Seen(onViewers)} {signIns.Said()}");

        signIns.Clear();
        var wrong = await Whole(await ByName("viewer", "wrong"));
        var said = signIns.Said();
        var recorded = string.Join(",", signIns.Recorded);
        var unknown = await Whole(await ByName("nobody", "wrong"));
        var adminWrong = await Whole(await ByName("admin", "wrong"));
        check("sign-in: a wrong password gets the same answer for a viewer, an administrator and a name there isn't; a viewer's is checked once (counted as one try) and recorded as Jellyfin does",
            wrong == unknown && wrong == adminWrong && wrong.StartsWith("401", StringComparison.Ordinal) && said == "viewer/check" && recorded == "viewer Phone", $"{wrong} / {unknown} / {adminWrong} / {said} / {recorded}");
        var nameless = await Whole(await Post("/Users/AuthenticateByName", Named("viewer", "wrong"), null));
        var namelessNobody = await Whole(await Post("/Users/AuthenticateByName", Named("nobody", "wrong"), null));
        check("sign-in: so does one that names no app or device (Jellyfin refuses it before it looks at the name)", nameless == namelessNobody && nameless.StartsWith("400", StringComparison.Ordinal), $"{nameless} / {namelessNobody}");

        var viewerById = await Post($"/Users/{viewerId:N}/Authenticate?pw={SignIns.Right}");
        var adminById = await Post($"/Users/{adminId}/Authenticate?pw={SignIns.Right}");
        var nobodyById = await Post($"/Users/{Guid.NewGuid():N}/Authenticate?pw={SignIns.Right}");
        check("sign-in: by id (Jellyfin's old Users/{id}/Authenticate): a viewer's refused; an administrator's, and an id Jellyfin doesn't know, go by",
            SignInRefused(viewerById) && In(adminById) && nobodyById.StatusCode == HttpStatusCode.NotFound, $"{Seen(viewerById)} {Seen(adminById)} {Seen(nobodyById)}");
        var slash = await Post("/Users/AuthenticateByName/", Named("viewer"));
        var lastViewer = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"admin\",\"username\":\"viewer\",\"Pw\":\"right\"}"));
        var lastAdmin = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"viewer\",\"Username\":\"admin\",\"Pw\":\"right\"}"));
        var utf16 = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"viewer\",\"Pw\":\"right\"}", Encoding.Unicode));
        var notJson = await Post("/Users/AuthenticateByName", Json("Username=viewer"));
        check("sign-in: it goes by the name Jellyfin read, however it is written (a slash at the end, two names, UTF-16); what Jellyfin can't read gets Jellyfin's answer",
            SignInRefused(slash) && SignInRefused(lastViewer) && In(lastAdmin) && SignInRefused(utf16) && notJson.StatusCode == HttpStatusCode.BadRequest, $"{Seen(slash)} {Seen(lastViewer)} {Seen(lastAdmin)} {Seen(utf16)} {Seen(notJson)}");

        var before = blankLookups();
        var emptyId = await Post($"/Users/{Guid.Empty}/Authenticate?pw=x");
        var byId = blankLookups() - before;
        var blank = await ByName("  ");
        check("sign-in: by the empty id, or with a blank name, it is nobody's, and the plugin doesn't ask Jellyfin's user manager (which throws on them)",
            byId == 1 && emptyId.StatusCode == HttpStatusCode.InternalServerError && blank.StatusCode == HttpStatusCode.Unauthorized && blankLookups() == before + 1, $"{Seen(emptyId)} {Seen(blank)} lookups that threw={before} {byId} {blankLookups()}");

        var others = await Post("/Other/Login", Named("viewer", "a code of its own"));
        check("sign-in: another plugin's sign-in action has its own check of the password, and is judged by its answer", SignInRefused(others), Seen(others));
        var quickViewer = await Post("/Users/AuthenticateWithQuickConnect", Json("{\"Secret\":\"viewer\"}"));
        var quickText = await quickViewer.Content.ReadAsStringAsync();
        var quickAdmin = await Post("/Users/AuthenticateWithQuickConnect", Json("{\"Secret\":\"admin\"}"));
        var quickUnknown = await Post("/Users/AuthenticateWithQuickConnect", Json("{\"Secret\":\"no such\"}"));
        check("sign-in: with Quick Connect, a viewer's is refused, with no token in the answer; an administrator's, and a code Jellyfin doesn't know, go by",
            SignInRefused(quickViewer) && quickText == "Back soon" && In(quickAdmin) && quickUnknown.StatusCode == HttpStatusCode.NotFound, $"{Seen(quickViewer)} {quickText} {Seen(quickAdmin)} {Seen(quickUnknown)}");
        signIns.Clear();
        var newcomer = await ByName("newcomer");
        var mail = await ByName("viewer@mail");
        check("sign-in: with a name only a sign-in plugin knows (a new user's, or a viewer's e-mail), a viewer's is refused before Jellyfin gives it a token", SignInRefused(newcomer) && SignInRefused(mail) && signIns.Said() == "newcomer/check viewer@mail/check", $"{Seen(newcomer)} {Seen(mail)} {signIns.Said()}");
        signIns.Clear();
        var promoted = await ByName("promoted");
        var once = signIns.Said();
        var demoted = await ByName("demoted");
        check("sign-in: whom a sign-in plugin makes an administrator as they sign in gets their token from one password check (a one-time code works once); whom it no longer makes one is refused",
            In(promoted) && (await promoted.Content.ReadAsStringAsync()).Contains("\"new\"", StringComparison.Ordinal) && once == "promoted/check promoted/direct" && SignInRefused(demoted), $"{Seen(promoted)} {once} {Seen(demoted)}");
    }

    // Maintenance ends while a viewer's password is checked (a sign-in plugin can take seconds). Off after.
    private static async Task OverMeanwhile(Action<string, bool, string?> check, MaintenanceService maintenance, HttpClient http, string baseUrl, SignIns signIns)
    {
        signIns.Meanwhile = () => maintenance.TurnOffAsync("admin", Guid.Empty);
        var late = await Request(http, HttpMethod.Post, baseUrl + "/Users/AuthenticateByName", body: Named("viewer", SignIns.Right), app: "Phone");
        check("sign-in: a viewer's whose password was still being checked as maintenance ended goes through", !maintenance.IsOn && late.StatusCode == HttpStatusCode.OK, Seen(late));
        signIns.Meanwhile = null;
    }

    // A sign-in whose device leaves before its body is whole: Jellyfin's to answer, not the gate's check failing.
    private static async Task CutOffSignIn(Action<string, bool, string?> check, Uri server, List<string> gateLog, List<string> caught)
    {
        gateLog.Clear();
        caught.Clear();
        using (var client = new System.Net.Sockets.TcpClient())
        {
            await client.ConnectAsync(server.Host, server.Port);
            await client.GetStream().WriteAsync(Encoding.ASCII.GetBytes("POST /Users/AuthenticateByName HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"Username\":\"vie"));
            await Task.Delay(200);
        }

        await TwoCopies.Until(() => caught.Count > 0);
        check("sign-in: one cut off midway is told once, by Jellyfin, not as the plugin's check failing", gateLog.Count == 0 && caught.Count == 1, $"{string.Join(" | ", gateLog)} / {string.Join(" | ", caught)}");
    }

    // Changed while on, it keeps the mode it came on with: "now" doesn't start letting the device playing finish, and
    // "finish" doesn't take the finishing device's pass away. Off before and after.
    private static async Task ModeChecks(Action<string, bool, string?> check, MaintenanceService maintenance, HttpClient http, string baseUrl)
    {
        Task<HttpResponseMessage> Finishing() => Request(http, HttpMethod.Get, baseUrl + "/UserViews", "finishing");
        async Task<string> ViewersMark() => Header(await Request(http, HttpMethod.Get, baseUrl + "/UserViews", "viewer"), MaintenanceStartupFilter.MarkHeader);
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
        var changed = await maintenance.TurnOnAsync("admin", Guid.Empty, "Back at 9", "finish", null);
        var stillOut = await Finishing();
        check("gate: \"now\" changed to \"finish\" while on stays \"now\" (its answer says so), with the new message: the device playing stays out",
            changed is { Mode: "now", Message: "Back at 9" } && Refused(stillOut), $"{changed.Mode} {changed.Message} {Seen(stillOut)}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
        var mark = await ViewersMark();
        var kept = await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
        var stillIn = await Finishing();
        var changedMark = await ViewersMark();
        check("gate: \"finish\" changed to \"now\" while on stays \"finish\": the device finishing its item still goes by", kept.Mode == "finish" && LetBy(stillIn), $"{kept.Mode} {Seen(stillIn)}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
        var nextMark = await ViewersMark();
        check("gate: a refusal's mark tells one maintenance from the next, and stays while this one is changed (the page script keeps it with the page to go back to)",
            mark.Length > 0 && changedMark == mark && nextMark.Length > 0 && nextMark != mark, $"{mark} {changedMark} {nextMark}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
    }

    // Outside the gate: catches what comes up through it, and notes it, and answers as Jellyfin's own exception middleware
    // does (12.4's ExceptionMiddleware.cs).
    private static Around Catches(List<string> caught) => new(async (context, rest) =>
    {
        try
        {
            await rest(context);
        }
        catch (Exception ex)
        {
            lock (caught)
            {
                caught.Add(ex.Message);
            }

            context.Response.StatusCode = ex switch
            {
                AuthenticationException => StatusCodes.Status401Unauthorized,
                KeyNotFoundException => StatusCodes.Status404NotFound, // for Jellyfin's ResourceNotFoundException
                ArgumentNullException => StatusCodes.Status400BadRequest,
                _ => StatusCodes.Status500InternalServerError
            };
            await context.Response.WriteAsync("Error processing request.");
        }
    });

    // Inside the gate: throws for /Throws, noting each time.
    private static Around Throws(List<string> thrown) => new((context, rest) =>
    {
        if (context.Request.Path != "/Throws")
        {
            return rest(context);
        }

        lock (thrown)
        {
            thrown.Add(context.Request.Path);
        }

        throw new InvalidOperationException("thrown inside the gate");
    });

    private static Task<HttpResponseMessage> Request(HttpClient http, HttpMethod method, string url, string? token = null, HttpContent? body = null, string? origin = null, string? app = null)
    {
        var req = new HttpRequestMessage(method, url) { Content = body };
        if (token is not null)
        {
            req.Headers.Add("X-Emby-Token", token);
        }

        if (app is not null)
        {
            req.Headers.Add("X-App", app);
        }

        if (origin is not null)
        {
            req.Headers.Add("Origin", origin);
        }

        return http.SendAsync(req);
    }

    private static StringContent Named(string name, string password = SignIns.Right) => new(JsonSerializer.Serialize(new { Username = name, Pw = password }), Encoding.UTF8, "application/json");

    private static User Administrator(string name)
    {
        var user = new User(name, "provider", "reset");
        user.SetPermission(PermissionKind.IsAdministrator, true);
        return user;
    }

    private static bool LetBy(HttpResponseMessage r) => r.StatusCode == HttpStatusCode.NotFound && !r.Headers.Contains(MaintenanceStartupFilter.MarkHeader);

    private static bool Refused(HttpResponseMessage r) => r.StatusCode == HttpStatusCode.Forbidden && r.Headers.Contains(MaintenanceStartupFilter.MarkHeader) && Code(r) == "ParentalControl";

    private static string Header(HttpResponseMessage r, string name) => r.Headers.TryGetValues(name, out var v) ? string.Join(",", v) : string.Empty;

    private static string Code(HttpResponseMessage r) => Header(r, "X-Application-Error-Code");

    private static string Seen(HttpResponseMessage r) => $"{(int)r.StatusCode} mark={r.Headers.Contains(MaintenanceStartupFilter.MarkHeader)} code={Code(r)}";
}

// A startup filter that adds one middleware, where it is registered among the others.
sealed class Around(Func<HttpContext, RequestDelegate, Task> middleware) : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(middleware);
        next(app);
    };
}

// Jellyfin's password check, faked: "right" is everyone's. Each is noted, and each token made.
public sealed class SignIns
{
    public const string Right = "right";

    private readonly List<string> _checked = [];

    public List<string> Recorded { get; } = [];

    // What happens while a password is checked.
    public Func<Task>? Meanwhile { get; set; }

    public void Clear()
    {
        _checked.Clear();
        Recorded.Clear();
    }

    public string Said() => string.Join(" ", _checked);

    // As Jellyfin's SessionManager once it knows who it is: a new token.
    public AuthenticationResult Session(User user)
    {
        _checked.Add(user.Username + "/token");
        return Answer(user.Id, user.Username);
    }

    public static AuthenticationResult Answer(Guid id, string? name) => new() { User = new UserDto { Id = id, Name = name }, AccessToken = "new" };

    // As Jellyfin's SessionManager.AuthenticateDirect: a token without a password check.
    public Task<AuthenticationResult> Direct(AuthenticationRequest request)
    {
        _checked.Add(request.Username + "/direct");
        return Task.FromResult(Answer(request.UserId, request.Username));
    }

    // As Jellyfin's UserManager.AuthenticateUser (12.4's UserManager.cs:536): no such name throws, a wrong password is null;
    // what a sign-in plugin knows and changes counts ("newcomer", "viewer@mail", "promoted", "demoted").
    public async Task<User?> Check(string name, string? password, bool session, User[] everyone)
    {
        _checked.Add(name + (session ? "/check" : "/check-no-session"));
        await (Meanwhile?.Invoke() ?? Task.CompletedTask);
        var user = name == "newcomer" ? new User(name, "provider", "reset") : everyone.FirstOrDefault(u => u.Username == (name == "viewer@mail" ? "viewer" : name));
        if (name is "promoted" or "demoted")
        {
            user!.SetPermission(PermissionKind.IsAdministrator, name == "promoted");
        }

        return user is null ? throw new AuthenticationException("Invalid username or password entered.") : password == Right ? user : null;
    }
}

// Jellyfin's sign-in actions (12.4's UserController.cs), with what its session manager does for them.
[ApiController]
[Route("Users")]
public sealed class SignInActions(IUserManager users, IAuthorizationContext auth, IEventManager events, SignIns signIns) : ControllerBase
{
    [HttpPost("{userId}/Authenticate")]
    public async Task<ActionResult<AuthenticationResult>> AuthenticateUser([FromRoute, Required] Guid userId, [FromQuery, Required] string pw)
        => users.GetUserById(userId) is { } user ? await AuthenticateUserByName(new ByName { Username = user.Username, Pw = pw }) : NotFound("User not found");

    [HttpPost("AuthenticateByName")]
    public async Task<ActionResult<AuthenticationResult>> AuthenticateUserByName([FromBody, Required] ByName request)
    {
        var app = await auth.GetAuthorizationInfo(Request);
        ArgumentException.ThrowIfNullOrEmpty(app.Client);
        if (string.IsNullOrWhiteSpace(request.Username))
        {
            throw new AuthenticationException("no name");
        }

        if (await users.AuthenticateUser(request.Username, request.Pw!, "here", true) is not { } user)
        {
            await events.PublishAsync(new AuthenticationRequestEventArgs(new AuthenticationRequest { Username = request.Username, App = app.Client }));
            throw new AuthenticationException("Invalid username or password entered.");
        }

        return signIns.Session(user);
    }

    [HttpPost("AuthenticateWithQuickConnect")]
    public ActionResult<AuthenticationResult> AuthenticateWithQuickConnect([FromBody, Required] Quick request)
        => users.GetUserByName(request.Secret) is { } user ? SignIns.Answer(user.Id, user.Username) : throw new KeyNotFoundException("no such request");

    public sealed class ByName
    {
        public string? Username { get; set; }

        public string? Pw { get; set; }
    }

    public sealed class Quick
    {
        [Required]
        public string Secret { get; set; } = null!;
    }
}

// Another plugin's sign-in action, which takes what Jellyfin wouldn't.
[ApiController]
[Route("Other")]
public sealed class OtherSignIn(IUserManager users) : ControllerBase
{
    [HttpPost("Login")]
    public ActionResult<AuthenticationResult> Login([FromBody, Required] SignInActions.ByName request)
        => users.GetUserByName(request.Username!) is { } user ? SignIns.Answer(user.Id, user.Username) : NotFound();
}
