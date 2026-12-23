using System;
using System.Collections.Concurrent;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Cors.Infrastructure;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Primitives;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>
/// While maintenance mode is on, refuses everyone but administrators, the way Jellyfin refuses a user outside the
/// hours their parental access schedule allows: 403 with X-Application-Error-Code ParentalControl, which
/// jellyfin-web answers with "Access is currently restricted" and its sign-in page (the plugin's page script shows the
/// maintenance screen over it, and returns to the page afterwards: nobody is signed out). A non-administrator's
/// sign-in gets a plain 403: "You are not authorized to access the server at this time". With maintenance off, each
/// request costs one check of a flag.
/// </summary>
public sealed class MaintenanceStartupFilter : IStartupFilter
{
    public const string MarkHeader = "X-Sci-Maintenance";

    // A longer key (the joined headers can reach Kestrel's 32 KB) is looked up each time rather than remembered.
    private const int LongestKeyKept = 1024;

    private static readonly TimeSpan CacheFor = TimeSpan.FromSeconds(30);

    private readonly MaintenanceService _maintenance;
    private readonly IServerConfigurationManager _config;
    private readonly ILogger<MaintenanceStartupFilter> _logger;
    private readonly ConcurrentDictionary<string, (DateTime At, Who? Who)> _who = new();

    // Set once a sign-in is remembered, cleared with the cache: while maintenance is off, a request reads this flag
    // rather than ask the cache whether it is empty (ConcurrentDictionary.IsEmpty takes every lock when it is).
    private volatile bool _remembers;

    // As Jellyfin takes it, once, as it starts (12.4's Startup.cs:177): one saved since counts from the next start.
    private string? _baseUrl;

    public MaintenanceStartupFilter(MaintenanceService maintenance, IServerConfigurationManager config, ILogger<MaintenanceStartupFilter> logger)
    {
        _maintenance = maintenance;
        _config = config;
        _logger = logger;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            _baseUrl = _config.GetNetworkConfiguration().BaseUrl;
            app.Use((context, rest) => !_maintenance.IsOn || Plugin.StandsAside ? Off(context, rest) : CheckAsync(context, rest)); // see the remarks on Plugin
            next(app);
        };
    }

    /// <summary>The token the request carries, in any of the places Jellyfin reads it from, or null for none.</summary>
    public static string? TokenKey(IHeaderDictionary headers, IQueryCollection query)
    {
        var key = string.Join('|', headers.Authorization.ToString(), headers["X-Emby-Authorization"].ToString(), headers["X-Emby-Token"].ToString(),
            headers["X-MediaBrowser-Token"].ToString(), query["ApiKey"].ToString(), query["api_key"].ToString());
        return key.Replace("|", string.Empty, StringComparison.Ordinal).Length == 0 ? null : key;
    }

    // Off, the sign-ins remembered are forgotten: on again, each is looked up afresh.
    private Task Off(HttpContext context, RequestDelegate rest)
    {
        if (_remembers)
        {
            _remembers = false;
            _who.Clear();
        }

        return rest(context);
    }

    private async Task CheckAsync(HttpContext context, RequestDelegate rest)
    {
        Answer answer;
        try
        {
            answer = await AnswerAsync(context).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // Our own check failed: Jellyfin answers as it would without the plugin.
            _logger.LogError(ex, "Server Control Interface: maintenance check failed for {Path}", context.Request.Path);
            answer = Answer.Pass;
        }

        if (answer == Answer.Pass)
        {
            // Outside the try: what the rest of the pipeline throws is Jellyfin's, and goes on up as it would without the plugin.
            await rest(context).ConfigureAwait(false);
            return;
        }

        await RefuseAsync(context, answer == Answer.Refuse).ConfigureAwait(false);
    }

    // The plugin's own checks, apart from the rest of the pipeline.
    private async Task<Answer> AnswerAsync(HttpContext context)
    {
        var request = context.Request;
        var path = MaintenanceRules.Relative((request.PathBase + request.Path).Value ?? "/", _baseUrl);
        if (MaintenanceRules.AlwaysOpen(request.Method, path))
        {
            return Answer.Pass;
        }

        if (MaintenanceRules.IsSignIn(request.Method, path))
        {
            return await SignInPassesAsync(context, path).ConfigureAwait(false) ? Answer.Pass : Answer.RefuseSignIn;
        }

        var key = TokenKey(request.Headers, request.Query);
        var who = key is null ? null : await WhoAsync(context, key).ConfigureAwait(false);
        return _maintenance.Passes(who is not null, who?.Privileged == true, who?.DeviceId, who?.UserId ?? Guid.Empty, MaintenanceRules.StreamItem(request.Method, path)) ? Answer.Pass : Answer.Refuse;
    }

    private async Task<Who?> WhoAsync(HttpContext context, string key)
    {
        var now = DateTime.UtcNow;
        if (_who.TryGetValue(key, out var hit) && now - hit.At < CacheFor)
        {
            return hit.Who;
        }

        Who? who = null;
        try
        {
            var info = await context.RequestServices.GetRequiredService<IAuthorizationContext>().GetAuthorizationInfo(context).ConfigureAwait(false);
            if (info.IsAuthenticated)
            {
                who = new Who(info.IsApiKey || MaintenanceService.IsAdministrator(info.User), info.DeviceId, info.UserId);
            }
        }
        catch (Exception ex)
        {
            // A token Jellyfin won't take, or a lookup that failed for now (SQLite's "database is locked" during a scan):
            // Jellyfin answers the request itself. Not remembered: remembered, a failed lookup would let a viewer's token
            // by for as long as it is kept.
            _logger.LogDebug(ex, "Server Control Interface: couldn't read the request's sign-in");
            return null;
        }

        if (key.Length <= LongestKeyKept)
        {
            if (_who.Count > 5000)
            {
                _who.Clear();
            }

            _who[key] = (now, who);
            _remembers = true;
        }

        return who;
    }

    // An administrator's sign-in passes, and one Jellyfin finds no user for (it answers that itself); anyone else's is
    // refused. So is a body this can't read: Jellyfin's model binding reads more than this does (UTF-16 too), and a body
    // let by unread would let any sign-in by. The empty id and a blank name are nobody: Jellyfin's lookups throw on them
    // (Jellyfin.Server.Implementations/Users/UserManager.cs:125 and :156), and so does its sign-in.
    private static async Task<bool> SignInPassesAsync(HttpContext context, string path)
    {
        var users = context.RequestServices.GetRequiredService<IUserManager>();
        if (MaintenanceRules.SignInUserId(path) is { } id)
        {
            return id == Guid.Empty || AdministratorOrNobody(users.GetUserById(id));
        }

        var (read, name) = await UserNameAsync(context.Request).ConfigureAwait(false);
        return read && (string.IsNullOrWhiteSpace(name) || AdministratorOrNobody(users.GetUserByName(name)));
    }

    private static bool AdministratorOrNobody(User? user) => user is null || MaintenanceService.IsAdministrator(user);

    // The name in a sign-in's body as Jellyfin reads it: of several "Username" keys (in any case) the last; a number,
    // true or false as its text, as its JsonDefaults' JsonStringConverter reads any token that isn't a string
    // (src/Jellyfin.Extensions/Json/Converters/JsonStringConverter.cs:16); null as none. Not read: a body that isn't a
    // JSON object in UTF-8, a name that is an object or an array, or a lone surrogate (Jellyfin's binding fails on those).
    private static async Task<(bool Read, string? Name)> UserNameAsync(HttpRequest request)
    {
        request.EnableBuffering();
        try
        {
            using var doc = await JsonDocument.ParseAsync(request.Body).ConfigureAwait(false);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                return (false, null);
            }

            string? name = null;
            foreach (var p in doc.RootElement.EnumerateObject())
            {
                if (p.Name.Equals("Username", StringComparison.OrdinalIgnoreCase))
                {
                    switch (p.Value.ValueKind)
                    {
                        case JsonValueKind.String:
                            name = p.Value.GetString();
                            break;
                        case JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False:
                            name = p.Value.GetRawText();
                            break;
                        case JsonValueKind.Null:
                            name = null;
                            break;
                        default:
                            return (false, null);
                    }
                }
            }

            return (true, name);
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            // InvalidOperationException: a key or name with a lone surrogate ("\ud800"), which JsonDocument parses but
            // JsonProperty.Name and GetString throw on.
            return (false, null);
        }
        finally
        {
            request.Body.Position = 0;
        }
    }

    private async Task RefuseAsync(HttpContext context, bool signedIn)
    {
        _maintenance.CountRefused();
        var response = context.Response;
        response.StatusCode = StatusCodes.Status403Forbidden;
        response.ContentType = "text/plain; charset=utf-8";
        response.Headers.CacheControl = "no-store";
        response.Headers[MarkHeader] = _maintenance.Mark();
        if (signedIn)
        {
            response.Headers["X-Application-Error-Code"] = "ParentalControl";
        }

        await AllowOriginAsync(context).ConfigureAwait(false);
        response.Headers.AccessControlExposeHeaders = "X-Application-Error-Code, " + MarkHeader;
        var line = _maintenance.PublicLine();
        await response.WriteAsync(line.Message ?? MaintenanceRules.DefaultMessage, Encoding.UTF8, context.RequestAborted).ConfigureAwait(false);
    }

    // The refusal goes out ahead of Jellyfin's UseCors (Jellyfin.Server's Startup, after the startup filters): without
    // its headers a client on another origin (the TV apps' bundled jellyfin-web, jellyfin-vue) can't read the 403, and
    // says the server is unreachable. So Jellyfin's policy (its CorsPolicyProvider, from the server's CORS hosts) is
    // applied here as UseCors applies it.
    private async Task AllowOriginAsync(HttpContext context)
    {
        if (StringValues.IsNullOrEmpty(context.Request.Headers.Origin))
        {
            return;
        }

        try
        {
            var services = context.RequestServices;
            if (services.GetService<ICorsPolicyProvider>() is { } provider && services.GetService<ICorsService>() is { } cors
                && await provider.GetPolicyAsync(context, null).ConfigureAwait(false) is { } policy)
            {
                cors.ApplyResult(cors.EvaluatePolicy(context, policy), context.Response);
            }
        }
        catch (Exception ex)
        {
            // Refused all the same, without the headers.
            _logger.LogDebug(ex, "Server Control Interface: couldn't apply Jellyfin's CORS policy to a refusal");
        }
    }

    private enum Answer
    {
        Pass,

        // Signed in: ParentalControl, and the page script's maintenance screen.
        Refuse,

        // A sign-in: a plain 403.
        RefuseSignIn
    }

    private sealed record Who(bool Privileged, string? DeviceId, Guid UserId);
}
