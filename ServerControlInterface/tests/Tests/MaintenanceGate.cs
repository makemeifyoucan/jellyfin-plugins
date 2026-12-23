// ---------------- Maintenance mode's gate, request by request
// The plugin registered as Jellyfin registers it, with Jellyfin's sign-in faked by token: "viewer" is a viewer's,
// "key" an API key's, "finishing" a viewer's on the device finishing its item, "borrowed" another viewer's naming that
// device (Jellyfin takes the device's id from the request's own header), "stranger" a token Jellyfin doesn't take,
// "broken" one whose lookup throws. No route answers: a request the gate lets by gets ASP.NET Core's 404. Around the
// gate, a middleware outside it catches what comes up through it (as Jellyfin's own exception middleware would), and
// one inside it throws for /Throws; the server has a CORS policy that allows any origin.
using System.Net;
using System.Text;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using MediaBrowser.Common.Net;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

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
        // Viewers named 1234, true and false, and an administrator named 4321, for names sent as a number, true or false.
        var admin = Administrator("admin");
        var viewer = new User("viewer", "provider", "reset");
        User[] everyone = [admin, viewer, Administrator("4321"), new("1234", "provider", "reset"), new("true", "provider", "reset"), new("false", "provider", "reset")];
        var lookups = 0;
        var auth = Fake<IAuthorizationContext>.Of((_, args) =>
        {
            Interlocked.Increment(ref lookups);
            var request = args![0] is HttpContext context ? context.Request : (HttpRequest)args[0]!;
            return request.Headers["X-Emby-Token"].ToString() switch
            {
                "key" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, IsApiKey = true }),
                "finishing" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "finishing-tv", User = everyone[1] }),
                "borrowed" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "finishing-tv", User = everyone[3] }),
                // A Chromecast's requests for its stream: the token of the phone that started it, and no device, which
                // Jellyfin fills in with the phone's (AuthorizationContext.cs:146-148 in 12.4).
                "cast" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "phone", User = everyone[1] }),
                "stranger" => Task.FromResult(new AuthorizationInfo { IsAuthenticated = false }),
                "broken" => Task.FromException<AuthorizationInfo>(new InvalidOperationException("no such token")),
                _ => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "viewer-tv" })
            };
        });
        // As Jellyfin's UserManager, the empty id and a blank name throw (noted: the gate shouldn't ask).
        var blankLookups = 0;
        object Blank()
        {
            Interlocked.Increment(ref blankLookups);
            throw new ArgumentException("Guid can't be empty, or invalid username");
        }

        var users = Fake<IUserManager>.Of((m, args) => m.Name switch
        {
            nameof(IUserManager.GetUserByName) => string.IsNullOrWhiteSpace((string?)args![0]) ? Blank() : everyone.FirstOrDefault(u => u.Username == (string)args[0]!),
            nameof(IUserManager.GetUserById) => (Guid)args![0]! == Guid.Empty ? Blank() : everyone.FirstOrDefault(u => u.Id == (Guid)args[0]!),
            _ => null
        });
        // One viewer playing on the device that will finish its item when maintenance mode is turned on with "finish".
        var playing = Services.Playing("finishing"); // on the device finishing-tv
        playing.UserId = viewer.Id;
        var sessions = Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? new[] { playing } : null);

        // Jellyfin's Base URL, as it was when it started.
        var settings = new NetworkConfiguration { BaseUrl = "/jellyfin" };
        var network = Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? settings : null);
        var web = Path.Combine(root, "web");
        Directory.CreateDirectory(web);
        File.WriteAllText(Path.Combine(web, "index.html"), "<!DOCTYPE html><html><head></head><body></body></html>");
        var thrown = new List<string>();
        var caught = new List<string>();
        var (app, baseUrl) = await TwoCopies.Host(web, TwoCopies.PathsIn(root), Fake<IPluginManager>.Of((_, _) => null), [typeof(Plugin).Assembly],
            services => services.AddSingleton(network).AddSingleton(auth).AddSingleton(users).AddSingleton(sessions).AddSingleton<IStartupFilter>(Catches(caught)).AddCors(o => o.AddDefaultPolicy(p => p.AllowAnyOrigin())),
            services => services.AddSingleton<IStartupFilter>(Throws(thrown)));
        try
        {
            var maintenance = app.Services.GetRequiredService<MaintenanceService>();
            using var http = new HttpClient();
            await GateChecks(check, maintenance, baseUrl, playing.NowPlayingItem.Id, () => lookups);
            await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
            await MoreGateChecks(check, http, baseUrl, () => lookups, thrown, caught);
            await SignInChecks(check, http, baseUrl, viewer.Id, admin.Id, () => blankLookups);
            settings.BaseUrl = string.Empty; // changed since: Jellyfin serves under the old one until it restarts
            var info = await Request(http, HttpMethod.Get, baseUrl + "/jellyfin/System/Info", "viewer");
            var items = await Request(http, HttpMethod.Get, baseUrl + "/jellyfin/UserViews", "viewer");
            check("gate: the Base URL Jellyfin started with counts, also once another is saved (a page loaded meanwhile would lose its sign-in)", LetBy(info) && Refused(items), Seen(info) + " " + Seen(items));
            await maintenance.TurnOffAsync("admin", Guid.Empty);
            await ModeChecks(check, maintenance, http, baseUrl);
        }
        finally
        {
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }

    private static async Task GateChecks(Action<string, bool, string?> check, MaintenanceService maintenance, string baseUrl, Guid finishingItem, Func<int> lookups)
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

        var off = await Send("/UserViews", "viewer");
        check("gate: off, a viewer's request goes by, and nobody's sign-in is looked up", LetBy(off) && lookups() == 0, $"{Seen(off)} lookups={lookups()}");

        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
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
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
        var stillRefused = await Send("/UserViews", "viewer");
        var finishing = await Send("/UserViews", "finishing");
        check("gate: off, a request forgets the sign-ins it remembered: on again, the viewer's is looked up afresh",
            LetBy(between) && stillRefused.StatusCode == HttpStatusCode.Forbidden && lookups() == before + 2, $"{Seen(between)} {Seen(stillRefused)} lookups {before} -> {lookups()}");
        check("gate: \"finish\": the device finishing its item goes by", LetBy(finishing), Seen(finishing));
        var borrowed = await Send("/UserViews", "borrowed");
        check("gate: \"finish\": another viewer's request naming that device doesn't", Refused(borrowed), Seen(borrowed));
        var castStream = await Send($"/Videos/{finishingItem}/hls1/main/0.ts", "cast");
        var castNew = await Send($"/Audio/{Guid.NewGuid()}/universal", "cast");
        var castElse = await Send("/UserViews", "cast");
        var otherStream = await Send($"/Videos/{finishingItem}/hls1/main/0.ts", "viewer");
        check("gate: \"finish\": the stream of the item finishing, asked for with its viewer's token alone (a Chromecast's), goes by; another item's, anything else with that token, or another viewer's, doesn't",
            LetBy(castStream) && Refused(castNew) && Refused(castElse) && Refused(otherStream), $"{Seen(castStream)} {Seen(castNew)} {Seen(castElse)} {Seen(otherStream)}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        var after = await Send("/UserViews", "viewer");
        check("gate: off again, the viewer's request goes by", LetBy(after), Seen(after));
    }

    // On ("now"): lookups that aren't remembered, the gate beside the rest of the pipeline, and its refusal's CORS headers.
    private static async Task MoreGateChecks(Action<string, bool, string?> check, HttpClient http, string baseUrl, Func<int> lookups, List<string> thrown, List<string> caught)
    {
        var before = lookups();
        var broken = await Request(http, HttpMethod.Get, baseUrl + "/UserViews", "broken");
        var brokenAgain = await Request(http, HttpMethod.Get, baseUrl + "/UserViews", "broken");
        check("gate: a lookup that throws isn't remembered: the same token is looked up again (one failing for now would let a viewer by for 30 s)",
            LetBy(broken) && LetBy(brokenAgain) && lookups() == before + 2, $"{Seen(broken)} {Seen(brokenAgain)} lookups {before} -> {lookups()}");
        var longToken = new string('t', 2000);
        before = lookups();
        var longOnce = await Request(http, HttpMethod.Get, baseUrl + "/UserViews", longToken);
        var longTwice = await Request(http, HttpMethod.Get, baseUrl + "/UserViews", longToken);
        check("gate: a token over 1 KB is looked up each time, not remembered", Refused(longOnce) && Refused(longTwice) && lookups() == before + 2,
            $"{Seen(longOnce)} {Seen(longTwice)} lookups {before} -> {lookups()}");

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

    // On ("now"): sign-ins, as Jellyfin reads them.
    private static async Task SignInChecks(Action<string, bool, string?> check, HttpClient http, string baseUrl, Guid viewerId, Guid adminId, Func<int> blankLookups)
    {
        Task<HttpResponseMessage> Post(string path, HttpContent? body = null) => Request(http, HttpMethod.Post, baseUrl + path, body: body);
        StringContent Json(string json, Encoding? encoding = null) => new(json, encoding ?? Encoding.UTF8, "application/json");
        bool SignInRefused(HttpResponseMessage r) => r.StatusCode == HttpStatusCode.Forbidden && r.Headers.Contains(MaintenanceStartupFilter.MarkHeader) && Code(r) == string.Empty;

        var viewerById = await Post($"/Users/{viewerId:N}/Authenticate?pw=x");
        var adminById = await Post($"/Users/{adminId}/Authenticate?pw=x");
        var nobodyById = await Post($"/Users/{Guid.NewGuid():N}/Authenticate?pw=x");
        check("gate: a sign-in by id (Jellyfin's old Users/{id}/Authenticate): a viewer's gets a plain 403; an administrator's, and an id Jellyfin doesn't know, go by",
            SignInRefused(viewerById) && LetBy(adminById) && LetBy(nobodyById), $"{Seen(viewerById)} {Seen(adminById)} {Seen(nobodyById)}");
        var slash = await Post("/Users/AuthenticateByName/", Json("{\"Username\":\"viewer\",\"Pw\":\"x\"}"));
        check("gate: a viewer's sign-in with a slash at the end (Jellyfin routes it all the same) gets a plain 403", SignInRefused(slash), Seen(slash));
        var lastViewer = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"admin\",\"username\":\"viewer\",\"Pw\":\"x\"}"));
        var lastAdmin = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"viewer\",\"Username\":\"admin\",\"Pw\":\"x\"}"));
        check("gate: a body naming two users goes by the last, as Jellyfin's model binding does: the viewer's sign-in refused, the administrator's let by",
            SignInRefused(lastViewer) && LetBy(lastAdmin), $"{Seen(lastViewer)} {Seen(lastAdmin)}");
        var utf16 = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"viewer\",\"Pw\":\"x\"}", Encoding.Unicode));
        var notJson = await Post("/Users/AuthenticateByName", Json("Username=viewer"));
        check("gate: a sign-in whose body the gate can't read (UTF-16, which Jellyfin reads; not JSON) gets a plain 403, not let by unread",
            SignInRefused(utf16) && SignInRefused(notJson), $"{Seen(utf16)} {Seen(notJson)}");

        // Jellyfin reads a name that isn't a string as its text (its JsonStringConverter), and fails on an object or array.
        var number = await Post("/Users/AuthenticateByName", Json("{\"Username\":1234,\"Pw\":\"x\"}"));
        var yes = await Post("/Users/AuthenticateByName", Json("{\"Username\":true,\"Pw\":\"x\"}"));
        var no = await Post("/Users/AuthenticateByName", Json("{\"username\":false,\"Pw\":\"x\"}"));
        var adminNumber = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"viewer\",\"Username\":4321,\"Pw\":\"x\"}"));
        check("gate: a name sent as a number, true or false is read as Jellyfin reads it, as its text: viewers named 1234, true and false get a plain 403; an administrator named 4321 goes by",
            SignInRefused(number) && SignInRefused(yes) && SignInRefused(no) && LetBy(adminNumber), $"{Seen(number)} {Seen(yes)} {Seen(no)} {Seen(adminNumber)}");
        var nested = await Post("/Users/AuthenticateByName", Json("{\"Username\":{\"Name\":\"viewer\"},\"Pw\":\"x\"}"));
        var listed = await Post("/Users/AuthenticateByName", Json("{\"Username\":[\"viewer\"],\"Username\":\"admin\",\"Pw\":\"x\"}"));
        var nulled = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"viewer\",\"Username\":null,\"Pw\":\"x\"}"));
        check("gate: a name that is an object or an array (Jellyfin's binding fails on those) gets a plain 403; null, the last, is no name: let by (Jellyfin refuses a sign-in without one)",
            SignInRefused(nested) && SignInRefused(listed) && LetBy(nulled), $"{Seen(nested)} {Seen(listed)} {Seen(nulled)}");
        var loneKey = await Post("/Users/AuthenticateByName", Json("{\"\\ud800\":1,\"Username\":\"viewer\",\"Pw\":\"x\"}"));
        var loneName = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"\\ud800\",\"Pw\":\"x\"}"));
        check("gate: a lone surrogate (\\ud800) in a key or the name, which parses but can't be read as text (Jellyfin's binding fails on it), gets a plain 403: not the gate's own check failing (let by, with an error in the log each time)",
            SignInRefused(loneKey) && SignInRefused(loneName), $"{Seen(loneKey)} {Seen(loneName)}");

        var emptyId = await Post($"/Users/{Guid.Empty}/Authenticate?pw=x");
        var blank = await Post("/Users/AuthenticateByName", Json("{\"Username\":\"  \",\"Pw\":\"x\"}"));
        check("gate: a sign-in by the empty id, or with a blank name, goes by as nobody's without asking Jellyfin's user manager (which throws on them: the gate's check failed, with an error in the log each time)",
            LetBy(emptyId) && LetBy(blank) && blankLookups() == 0, $"{Seen(emptyId)} {Seen(blank)} lookups that threw={blankLookups()}");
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

    // Outside the gate: catches what comes up through it, as Jellyfin's own exception middleware would, and notes it.
    private static Around Catches(List<string> caught) => new(async (context, rest) =>
    {
        try
        {
            await rest(context);
        }
        catch (InvalidOperationException ex)
        {
            lock (caught)
            {
                caught.Add(ex.Message);
            }

            context.Response.StatusCode = StatusCodes.Status500InternalServerError;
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

    private static Task<HttpResponseMessage> Request(HttpClient http, HttpMethod method, string url, string? token = null, HttpContent? body = null, string? origin = null)
    {
        var req = new HttpRequestMessage(method, url) { Content = body };
        if (token is not null)
        {
            req.Headers.Add("X-Emby-Token", token);
        }

        if (origin is not null)
        {
            req.Headers.Add("Origin", origin);
        }

        return http.SendAsync(req);
    }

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
